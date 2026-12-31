// 从 vscode-tinyphp 提取关键字/类型/内置函数/常量/预处理与片段词表，生成 CM6 用的静态 JSON。
// 用法：node tools/extract-lang.mjs [vscode-tinyphp 路径]
// 默认取 ../vscode-tinyphp（也可用环境变量 TINYPHP_VSCODE_DIR 指定）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vsDir = process.argv[2] || process.env.TINYPHP_VSCODE_DIR || path.resolve(root, '../vscode-tinyphp');
const parserPath = path.join(vsDir, 'server/src/tinyphp-parser.ts');
const snippetsPath = path.join(vsDir, 'snippets/tinyphp.json');
const langCfgPath = path.join(vsDir, 'language-configuration.json');

for (const p of [parserPath, snippetsPath]) {
  if (!fs.existsSync(p)) {
    console.error('vscode-tinyphp source file not found: ' + p + ' (pass path as argv[2] or set TINYPHP_VSCODE_DIR)');
    process.exit(1);
  }
}

const ts = fs.readFileSync(parserPath, 'utf8');

function extractObjectLiteral(constName) {
  const marker = new RegExp('const\\s+' + constName + '(?::[^=]+)?=\\s*\\{');
  const m = marker.exec(ts);
  if (!m) throw new Error('cannot find ' + constName + ' in tinyphp-parser.ts');
  const start = m.index + m[0].length - 1;
  let depth = 0, quote = null, esc = false;
  for (let i = start; i < ts.length; i++) {
    const ch = ts[i];
    if (quote) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return Function('return (' + ts.slice(start, i + 1) + ');')();
      }
    }
  }
  throw new Error('unterminated object literal for ' + constName);
}

const keywordDocs = extractObjectLiteral('keywordDocs');
const functionDocs = extractObjectLiteral('functionDocs');
const preprocessorDocs = extractObjectLiteral('preprocessorDocs');
const cInteropDocs = extractObjectLiteral('cInteropDocs');

const rawSnips = JSON.parse(fs.readFileSync(snippetsPath, 'utf8'));
const snippets = [];
const seenPrefix = new Set();
for (const s of Object.values(rawSnips)) {
  const body = Array.isArray(s.body) ? s.body.join('\n') : String(s.body);
  for (const pref of (Array.isArray(s.prefix) ? s.prefix : [s.prefix])) {
    if (seenPrefix.has(pref)) continue;
    seenPrefix.add(pref);
    snippets.push({ prefix: pref, title: s['description'] || pref, body });
  }
}

const cfg = fs.existsSync(langCfgPath) ? JSON.parse(fs.readFileSync(langCfgPath, 'utf8')) : {};

const types = [];
for (const [word, doc] of Object.entries(keywordDocs)) {
  if (doc.category === 'Type') types.push(word);
}

const out = {
  keywords: keywordDocs,
  functions: functionDocs,
  preprocessor: preprocessorDocs,
  cInterop: cInteropDocs,
  types,
  snippets,
  languageConfig: {
    comments: cfg.comments || { lineComment: '//', blockComment: ['/*', '*/'] },
    brackets: cfg.brackets || [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: (cfg.autoClosingPairs || []).filter(p => p.open !== '/**'),
  },
};

const outPath = path.join(root, 'tools/editor/lang-data.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n');
console.log(`generated ${path.relative(root, outPath)}: keywords=${Object.keys(keywordDocs).length} functions=${Object.keys(functionDocs).length} types=${types.length} snippets=${snippets.length}`);
