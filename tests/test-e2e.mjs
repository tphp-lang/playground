// playground 前端 E2E（真实 Edge 无头浏览器 + CDP，Node 24+ 原生 WebSocket/fetch）
// 覆盖 M1 运行/诊断闭环与 M2 示例库、display 只读转副本、--cc 选择、生成的 C Tab 懒加载。
// 用法：node tests/test-e2e.mjs
import { spawn, spawnSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tinyRoot = process.env.TINYPHP_ROOT || path.resolve(root, '../TinyPHP');
const isWin = process.platform === 'win32';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-e2e-'));
const workRoot = path.join(tmp, 'work');
for (const sub of ['view', 'assets', 'examples']) {
  fs.cpSync(path.join(root, sub), path.join(workRoot, sub), { recursive: true });
}
const edgeCandidates = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const edgeBin = process.env.EDGE_BIN || edgeCandidates.find(p => fs.existsSync(p));
if (!edgeBin) { console.error('Edge/Chrome not found'); process.exit(2); }

const port = 19700 + Math.floor(Math.random() * 250);
const base = `http://127.0.0.1:${port}`;

let pgProc = null, edgeProc = null;
function killTree(p) {
  if (!p || !p.pid) return;
  try {
    if (isWin) execSync(`taskkill /PID ${p.pid} /T /F`, { stdio: 'ignore' });
    else p.kill('SIGKILL');
  } catch { }
}
function cleanup() {
  killTree(edgeProc);
  killTree(pgProc);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
}
process.on('exit', cleanup);

let pass = 0, fail = 0;
function check(cond, label, detail = '') {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label + (detail ? ' — ' + detail : '')); }
}

// 1. 编译最新后端到临时目录并启动（使用隔离的 PLAYGROUND_ROOT）
const exe = path.join(tmp, isWin ? 'playground.exe' : 'playground');
const build = spawnSync(process.env.PHP_BIN || 'php', [
  path.join(tinyRoot, 'main.php'), 'build',
  'main.tp', 'runner.tp', 'config.tp', 'cgen.tp', '-o', exe,
], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) { console.error('backend build failed'); process.exit(1); }

pgProc = spawn(exe, [], {
  cwd: workRoot,
  env: {
    ...process.env,
    PLAYGROUND_PORT: String(port),
    PLAYGROUND_ROOT: workRoot,
    PLAYGROUND_TPHP_BIN: process.env.PHP_BIN || 'php',
    PLAYGROUND_TPHP_MAIN: path.join(tinyRoot, 'main.php'),
  },
  stdio: 'ignore',
});

let up = false;
for (let i = 0; i < 60; i++) {
  try { const r = await fetch(base + '/healthz'); if (r.ok) { up = true; break; } } catch { }
  await new Promise(r => setTimeout(r, 200));
}
if (!up) { console.error('backend not ready'); process.exit(1); }

// 2. 启动 Edge 无头
const userDataDir = path.join(tmp, 'edge-profile');
fs.mkdirSync(userDataDir, { recursive: true });
edgeProc = spawn(edgeBin, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--window-size=1440,900', '--remote-debugging-port=0',
  '--user-data-dir=' + userDataDir, 'about:blank',
], { stdio: 'ignore' });

const devPortFile = path.join(userDataDir, 'DevToolsActivePort');
let cdpPort = 0;
for (let i = 0; i < 80; i++) {
  if (fs.existsSync(devPortFile)) {
    const txt = fs.readFileSync(devPortFile, 'utf8').split(/\r?\n/);
    if (txt[0]) { cdpPort = parseInt(txt[0], 10); break; }
  }
  await new Promise(r => setTimeout(r, 100));
}
if (!cdpPort) { console.error('DevToolsActivePort not written'); process.exit(1); }

let targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
let pageTarget = targets.find(t => t.type === 'page');
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let msgId = 0;
const pending = new Map();
const jsErrors = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error)));
    else resolve(m.result);
  } else if (m.method === 'Runtime.exceptionThrown') {
    jsErrors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception');
  }
};
function send(method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evalJs(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval exception');
  return r.result?.value;
}
async function waitUntil(expr, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await evalJs(expr)) return true;
    await new Promise(r => setTimeout(r, 150));
  }
  return false;
}
async function shot(file) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const out = path.join(os.tmpdir(), file);
  fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
  return out;
}
async function selectExample(slug) {
  await evalJs(`(() => { const s = document.getElementById('example-select'); s.value = ${JSON.stringify(slug)}; s.dispatchEvent(new Event('change')); })()`);
}

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: base + '/' });

// M1+M2 首屏：编辑器渲染，默认 hello 示例从 /api/example/hello 载入
check(await waitUntil(`!!window.TPEditor && document.querySelectorAll('.cm-line').length >= 4 && window.TPEditor.getValue().includes('hello tinyphp')`), 'editor renders and loads default hello example');
check(await waitUntil(`document.getElementById('example-select').options.length >= 8`), 'example dropdown populated from /api/examples');
const meta = await evalJs(`({
  title: document.title,
  ver: document.getElementById('ver-label').textContent,
  backend: document.getElementById('st-backend').textContent,
  selected: document.getElementById('example-select').value,
  cc: document.getElementById('cc-select').value,
  runVisible: getComputedStyle(document.getElementById('pane-run')).display !== 'none',
  prismC: !!(window.Prism && window.Prism.languages && window.Prism.languages.c)
})`);
check(meta.title.includes('TinyPHP Playground') && meta.runVisible, 'page title & default output pane ok');
check(meta.ver.includes('tphp') && meta.backend.startsWith('playground v') && meta.backend.includes('tphp'), 'version labels loaded (topbar + status bar)', JSON.stringify(meta));
check(meta.selected === 'hello' && meta.cc === 'tcc' && meta.prismC, 'default example=hello, default cc=tcc, Prism C loaded', JSON.stringify(meta));

// 运行默认示例
await evalJs(`document.getElementById('run-btn').click()`);
check(await waitUntil(`document.getElementById('st-result').textContent === '运行成功'`, 20000), 'run default example succeeds');
const runOut = await evalJs(`({
  text: document.getElementById('pane-run').textContent,
  timing: document.getElementById('st-timing').textContent
})`);
check(runOut.text.includes('hello tinyphp') && runOut.timing.includes('· tcc'), 'stdout and timing/cc indicator shown', JSON.stringify(runOut));

// 点开「生成的 C」懒加载（刚运行过同 code+flags，直接命中 /api/run 预填缓存）
await evalJs(`document.querySelector('[data-tab="c"]').click()`);
check(await waitUntil(`document.getElementById('c-meta-text').textContent.includes('编译成功') && document.querySelectorAll('#pane-c-pre code .token').length > 5`, 20000), 'C tab lazy-loads and highlights generated C via Prism');
const cPane1 = await evalJs(`document.getElementById('pane-c-pre').textContent`);
check(cPane1.includes('prelude.h') && cPane1.includes('tphp_main'), 'C source contains TinyPHP prelude include and tphp_main', cPane1.slice(0, 120));
const shotC = await shot('pg-m2-c.png');
console.log('SCREENSHOT ' + shotC);

// 代码修改后 C Tab 自动识别签名变化并重新拉取（生成的 C 含新字符串字面量）
await evalJs(`window.TPEditor.setValue('function main(): void {\\n    println("c-mark-7788");\\n}\\n')`);
await evalJs(`document.querySelector('[data-tab="run"]').click()`);
await evalJs(`document.querySelector('[data-tab="c"]').click()`);
check(await waitUntil(`document.getElementById('pane-c-pre').textContent.includes('c-mark-7788')`, 20000), 'C tab refreshes C source after code edit (matches new literal)');

// 语法错误 → 自动切「编译诊断」
await evalJs(`window.TPEditor.setValue("function main(): void {\\n    \\\$x: int = \\"bad\\";\\n}\\n")`);
await evalJs(`document.getElementById('run-btn').click()`);
check(await waitUntil(`document.getElementById('st-result').textContent === '运行未成功'`, 20000), 'compile error shows 运行未成功');
const diagState = await evalJs(`({
  diagShown: document.getElementById('pane-diag').classList.contains('show'),
  diagText: document.getElementById('pane-diag').textContent
})`);
check(diagState.diagShown && diagState.diagText.includes('error'), 'auto-switches to 编译诊断 tab with compiler message');
const shotDiag = await shot('pg-m2-diag.png');
console.log('SCREENSHOT ' + shotDiag);

// 切换 run 类型示例（types）并可正常编辑运行
await selectExample('types');
check(await waitUntil(`window.TPEditor.getValue().includes('name-first') && !window.TPEditor.isReadOnly()`), 'selecting types example loads editable code');
await evalJs(`document.getElementById('run-btn').click()`);
check(await waitUntil(`document.getElementById('st-result').textContent === '运行成功'`, 20000), 'types example runs to 运行成功');
const typesOut = await evalJs(`document.getElementById('pane-run').textContent`);
check(typesOut.includes('nullable fallback = -1'), 'types example output matches expectation', typesOut.trim().slice(-80));

// display 示例：只读 + 提示条 + 运行置灰
await selectExample('http-server');
check(await waitUntil(`window.TPEditor.isReadOnly() === true && document.getElementById('display-banner').style.display !== 'none'`), 'display example enters read-only mode with banner');
const roState = await evalJs(`({
  runDisabled: document.getElementById('run-btn').disabled,
  contentEditable: document.querySelector('.cm-content').getAttribute('contenteditable'),
  hasWeb: window.TPEditor.getValue().includes('Http\\\\Web')
})`);
check(roState.runDisabled && roState.contentEditable === 'false' && roState.hasWeb, 'read-only state disables run button and contenteditable, code intact', JSON.stringify(roState));
const shotRo = await shot('pg-m2-display.png');
console.log('SCREENSHOT ' + shotRo);

// 转为可编辑副本
await evalJs(`document.getElementById('to-copy-btn').click()`);
const copyState = await evalJs(`({
  ro: window.TPEditor.isReadOnly(),
  bannerShown: getComputedStyle(document.getElementById('display-banner')).display !== 'none',
  runDisabled: document.getElementById('run-btn').disabled,
  contentEditable: document.querySelector('.cm-content').getAttribute('contenteditable')
})`);
check(!copyState.ro && !copyState.bannerShown && !copyState.runDisabled && copyState.contentEditable === 'true', '「转为可编辑副本」 unlocks editor and run button', JSON.stringify(copyState));

// 重置示例：恢复当前示例原文并回到 display 只读态
await evalJs(`window.TPEditor.setValue('changed code')`);
await evalJs(`document.getElementById('reset-btn').click()`);
check(await waitUntil(`window.TPEditor.isReadOnly() === true && window.TPEditor.getValue().includes('Http\\\\Web') && window.TPEditor.getValue().includes('function main')`), 'reset button restores current display example original read-only state');

// --cc 选择 UI：切到 clang 运行验证编译器切换与状态栏指标
await selectExample('hello');
check(await waitUntil(`window.TPEditor.getValue().includes('hello tinyphp') && !window.TPEditor.isReadOnly()`), 'switch back to hello example');
await evalJs(`(() => { const s = document.getElementById('cc-select'); s.value = 'clang'; s.dispatchEvent(new Event('change')); })()`);
await evalJs(`document.getElementById('run-btn').click()`);
check(await waitUntil(`document.getElementById('st-result').textContent === '运行成功'`, 20000), 'running with --cc clang succeeds');
const clangTiming = await evalJs(`document.getElementById('st-timing').textContent`);
check(clangTiming.includes('· clang'), 'status bar shows active compiler clang', clangTiming);

// C 互操作禁用提示
await evalJs(`window.TPEditor.setValue("function main(): void { C_system(cStr(\\"echo x\\")); }\\n")`);
await evalJs(`document.getElementById('run-btn').click()`);
await waitUntil(`document.getElementById('st-result').textContent === '运行未成功'`, 10000);
const cErrLabel = await evalJs(`document.getElementById('st-error').textContent`);
check(cErrLabel.includes('C 互操作'), 'C interop disabled label shown in status bar', cErrLabel);

check(jsErrors.length === 0, 'no uncaught JS exceptions on page', jsErrors.join(' | '));

console.log(`\n${pass} passed, ${fail} failed`);
ws.close();
cleanup();
process.exit(fail > 0 ? 1 : 0);
