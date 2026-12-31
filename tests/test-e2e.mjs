// playground 前端 E2E（真实 Edge 无头浏览器 + CDP，Node 24+ 原生 WebSocket/fetch）
// 用法：node tests/test-e2e.mjs
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..');
const tinyRoot = process.env.TINYPHP_ROOT || path.resolve(root, '../TinyPHP');
const isWin = process.platform === 'win32';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-e2e-'));
const edgeCandidates = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const edgeBin = process.env.EDGE_BIN || edgeCandidates.find(p => fs.existsSync(p));
if (!edgeBin) { console.error('Edge/Chrome not found'); process.exit(2); }

const port = 18600 + Math.floor(Math.random() * 300);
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

// 1. 启动后端
const exe = path.join(root, isWin ? 'playground.exe' : 'playground');
// 确保后端为最新源码编译
execSync(`${JSON.stringify(process.env.PHP_BIN || 'php')} ${JSON.stringify(path.join(tinyRoot, 'main.php'))} build main.tp runner.tp config.tp -o ${JSON.stringify(exe)}`, { cwd: root, stdio: 'inherit' });

pgProc = spawn(exe, [], {
  cwd: root,
  env: {
    ...process.env,
    PLAYGROUND_PORT: String(port),
    PLAYGROUND_ROOT: root,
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
    jsErrors.push(m.params?.exceptionDetails?.text || 'exception');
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
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval exception');
  return r.result?.value;
}
async function waitUntil(expr, timeoutMs = 15000) {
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

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: base + '/' });

check(await waitUntil(`!!window.TPEditor && document.querySelectorAll('.cm-line').length >= 5`), 'editor renders with syntax lines');
const meta = await evalJs(`({
  title: document.title,
  ver: document.getElementById('ver-label').textContent,
  lineCount: document.querySelectorAll('.cm-line').length,
  runVisible: getComputedStyle(document.getElementById('pane-run')).display !== 'none'
})`);
check(meta.title.includes('TinyPHP Playground'), 'page title is playground', meta.title);
check(meta.ver.includes('tphp'), 'version label loaded via /api/version', meta.ver);
check(meta.runVisible, 'default output pane visible');

// 3. 点击运行默认示例
await evalJs(`document.getElementById('run-btn').click()`);
check(await waitUntil(`document.getElementById('st-result').textContent === '运行成功'`, 20000), 'run button executes to 运行成功');
const runOut = await evalJs(`({
  text: document.getElementById('pane-run').textContent,
  timing: document.getElementById('st-timing').textContent
})`);
check(runOut.text.includes('hello tinyphp: 42'), 'stdout pane shows hello tinyphp: 42', runOut.text.trim());
const shot1 = await shot('pg-m1-success.png');
console.log('SCREENSHOT ' + shot1);

// 4. 语法错误 → 自动切到「编译诊断」
await evalJs(`window.TPEditor.setValue("function main(): void {\\n    \\\$x: int = \\"bad\\";\\n}\\n")`);
await evalJs(`document.getElementById('run-btn').click()`);
check(await waitUntil(`document.getElementById('st-result').textContent === '运行未成功'`, 20000), 'compile error shows 运行未成功');
const diagState = await evalJs(`({
  diagShown: document.getElementById('pane-diag').classList.contains('show'),
  diagText: document.getElementById('pane-diag').textContent,
  err: document.getElementById('st-error').textContent
})`);
check(diagState.diagShown && diagState.diagText.includes('error'), 'auto-switches to 编译诊断 tab with compiler message', diagState.diagText.slice(0, 120));
const shot2 = await shot('pg-m1-diag.png');
console.log('SCREENSHOT ' + shot2);

// 5. 重置示例按钮恢复默认代码
await evalJs(`document.getElementById('reset-btn').click()`);
const afterReset = await evalJs(`window.TPEditor.getValue().includes('hello tinyphp')`);
check(afterReset, 'reset button restores default code');

// 6. C 互操作提示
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
