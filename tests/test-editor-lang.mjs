// TinyPHP 编辑器语言模式（高亮 + 补全 + 片段模板转换）纯逻辑单元测试（Node 24+ 直接运行，无需浏览器）
// 用法：node tests/test-editor-lang.mjs
import { tinyphpLanguage, lspToCmSnippet, lspBodyToPreview, tpCompletionSource } from '../tools/editor/lang.js';

let pass = 0, fail = 0;
function check(cond, label, detail = '') {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label + (detail ? ' — ' + detail : '')); }
}

class MockStream {
  constructor(line) { this.line = line; this.pos = 0; }
  sol() { return this.pos === 0; }
  eol() { return this.pos >= this.line.length; }
  peek() { return this.pos < this.line.length ? this.line[this.pos] : undefined; }
  next() { return this.pos < this.line.length ? this.line[this.pos++] : undefined; }
  eatSpace() {
    const s = this.pos;
    while (this.pos < this.line.length && (this.line[this.pos] === ' ' || this.line[this.pos] === '\t')) this.pos++;
    return this.pos > s;
  }
  skipToEnd() { this.pos = this.line.length; }
  match(pattern, consume = true) {
    const rest = this.line.slice(this.pos);
    if (pattern instanceof RegExp) {
      const m = pattern.exec(rest);
      if (!m || m.index !== 0) return false;
      if (consume !== false) this.pos += m[0].length;
      return m;
    }
    if (!rest.startsWith(pattern)) return false;
    if (consume !== false) this.pos += pattern.length;
    return true;
  }
}

const parser = tinyphpLanguage.streamParser;

function tokenize(code) {
  const state = parser.startState();
  const linesOut = [];
  for (const line of code.split('\n')) {
    const toks = [];
    if (line.length === 0) {
      if (parser.blankLine) parser.blankLine(state);
      linesOut.push(toks);
      continue;
    }
    const st = new MockStream(line);
    while (st.pos < line.length) {
      const before = st.pos;
      const tag = parser.token(st, state);
      toks.push({ text: line.slice(before, st.pos), tag });
      if (st.pos === before) st.next();
    }
    linesOut.push(toks);
  }
  return { lines: linesOut, state, flat: linesOut.flat() };
}

function tagOf(res, text) {
  const t = res.flat.find(t => t.text === text);
  return t ? t.tag : null;
}

// 1. 基础声明、类型、name-first、可空与 or/ERR
const r1 = tokenize([
  'function main(): void {',
  '    $x: ?int = null;',
  '    $r = parse() or { ERR };',
  '}',
].join('\n'));
check(tagOf(r1, 'function') === 'kw' && tagOf(r1, 'main') === 'fnName', 'function keyword & function name tokens');
check(tagOf(r1, 'void') === 'type' && tagOf(r1, 'int') === 'type', 'builtin types highlighted as type');
check(tagOf(r1, 'or') === 'ctrl' && tagOf(r1, 'ERR') === 'atom' && tagOf(r1, 'null') === 'atom', 'or control keyword and ERR/null atoms');

// 2. class / extends / 成员属性 / 字符串保护 / 非规范关键字不高亮
const r2 = tokenize([
  'class Dog extends Animal {',
  '    public function speak(): string { return $this->name + "extern while #flag"; }',
  '}',
  '// class InComment',
].join('\n'));
check(tagOf(r2, 'Dog') === 'clsName' && tagOf(r2, 'Animal') === 'type' && tagOf(r2, 'speak') === 'fnName', 'class name, extends type, method name highlighted');
check(tagOf(r2, 'name') === 'prop', 'member after -> highlighted as property');
check(r2.flat.filter(t => t.tag === 'str').some(t => t.text.includes('extern while #flag')), 'keyword-like text inside string stays string');
check(tagOf(r2, 'while') !== 'kw' && tagOf(r2, 'while') !== 'ctrl', 'PHP-only while not treated as TinyPHP keyword');

// 3. 预处理指令与头文件路径、#[export]、extern C_
const r3 = tokenize([
  '#include <stdio.h>',
  '#flag -lm',
  '#if windows',
  '#[export("my_fn")]',
  'extern fn C_sqrt($x: f64): f64;',
].join('\n'));
check(tagOf(r3, '#include') === 'meta' && tagOf(r3, '<stdio.h>') === 'str', '#include directive + header path string');
check(tagOf(r3, '#flag') === 'meta' && tagOf(r3, '#if') === 'meta', '#flag and #if directives as meta');
check(r3.flat.some(t => t.tag === 'meta' && t.text.startsWith('#[export')), '#[export] annotation as meta');
check(tagOf(r3, 'C_sqrt') === 'atom', 'C_ extern symbol as atom');

// 4. heredoc 与范围 0..4、管道 |>
const r4 = tokenize([
  '$s = <<<EOT',
  'line $x "quoted',
  'EOT;',
  'for (0..4 as $i) { $y = $i |> ##; }',
].join('\n'));
check(r4.lines[1].length === 1 && r4.lines[1][0].tag === 'str' && r4.lines[2][0].tag === 'str' && r4.state.heredoc === null, 'heredoc body and closing tag stay string');
check(tagOf(r4, '0') === 'num' && tagOf(r4, '..') === 'op' && tagOf(r4, '4') === 'num', 'range 0..4 tokens not swallowed into float');
check(r4.flat.some(t => t.text === '|>' && t.tag === 'op'), 'pipe operator |>');

// 5. 片段转换
check(lspToCmSnippet('enum ${1:Color}: ${2|int,string|} {\n\t${0}\n}').includes('${2:int}'), 'LSP choice placeholder converted to default value');
const vs = lspToCmSnippet('\\$${1:name}:${2:int} = ${0:0};');
check(vs === '$${1:name}:${2:int} = ${0:0};', 'LSP escaped dollar unescaped for CM6 snippet (' + vs + ')');
const ns = lspToCmSnippet('namespace ${1:App\\\\Module};');
check(ns === 'namespace ${1:App\\Module};', 'LSP escaped backslash unescaped to single separator (' + ns + ')');
check(lspToCmSnippet('fn(\\$${1:x}: ${2:int}): ${3:int} => ${0:$1}').includes('=> ${0}'), '${0:$1} converted to final cursor ${0}');
check(lspBodyToPreview('enum ${1:Color}: ${2|int,string|} {\n\t${0}\n}') === 'enum Color: int {\n\t\n}', 'snippet preview strips placeholder markup cleanly');

// 6. 补全来源测试
function mockCtx(docText, cursorOffset = docText.length, explicit = false) {
  const doc = docText.slice(0, cursorOffset);
  return {
    pos: cursorOffset,
    explicit,
    state: { doc: { toString: () => docText, sliceString: (a, b) => docText.slice(a, b) } },
    matchBefore(re) {
      const m = new RegExp('(?:' + re.source + ')$').exec(doc.slice(-200));
      if (!m) return null;
      return { from: cursorOffset - m[0].length, to: cursorOffset, text: m[0] };
    },
  };
}

const c1 = tpCompletionSource(mockCtx('pri'));
check(c1 && c1.options.some(o => o.label === 'print') && c1.options.some(o => o.label === 'printf'), 'completion for "pri" includes print and printf');

const c2 = tpCompletionSource(mockCtx('#inc'));
check(c2 && c2.options.some(o => o.label === '#include') && !c2.options.some(o => o.label === 'function'), 'completion for "#inc" gives preprocessor directives');

const c3 = tpCompletionSource(mockCtx('$myLocal: int = 1;\n$my', undefined, true));
check(c3 && c3.options.some(o => o.label === '$myLocal'), 'completion after $ suggests local variables');

const c4 = tpCompletionSource(mockCtx('', undefined, true));
const labels4 = new Set(c4.options.map(o => o.label));
check(labels4.has('function') && labels4.has('int') && labels4.has('println') && labels4.has('TPHP_VERSION') && labels4.has('main') && labels4.has('foras') && labels4.has('classc'),
  'explicit completion includes keywords, types, builtins, constants and snippets');

const c5 = tpCompletionSource(mockCtx('function myCustomFn(): void {}\nclass MyThing {}\nmy', undefined, true));
check(c5.options.some(o => o.label === 'myCustomFn'), 'local document functions included in completion');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
