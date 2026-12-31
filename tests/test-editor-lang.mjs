// TinyPHP 轻量语法高亮纯逻辑单元测试（Node 24+ 直接运行，无需浏览器）
// 用法：node tests/test-editor-lang.mjs
import { tinyphpLanguage } from '../tools/editor/lang.js';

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

const r1 = tokenize([
  'function main(): void {',
  '    $x: ?int = null;',
  '    $r = parse() or { ERR };',
  '}',
].join('\n'));
check(tagOf(r1, 'function') === 'kw' && tagOf(r1, 'main') === 'fnName', 'function keyword & function name tokens');
check(tagOf(r1, 'void') === 'type' && tagOf(r1, 'int') === 'type', 'builtin types highlighted as type');
check(tagOf(r1, 'or') === 'ctrl' && tagOf(r1, 'ERR') === 'atom' && tagOf(r1, 'null') === 'atom', 'or control keyword and ERR/null atoms');
check(tagOf(r1, '?') === 'op', 'nullable marker highlighted as operator');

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

const r4 = tokenize([
  '$s = <<<EOT',
  'line $x "quoted',
  'EOT;',
  'for (0..4 as $i) { $y = $i |> ##; }',
].join('\n'));
check(r4.lines[1].length === 1 && r4.lines[1][0].tag === 'str' && r4.lines[2][0].tag === 'str' && r4.state.heredoc === null, 'heredoc body and closing tag stay string');
check(tagOf(r4, '0') === 'num' && tagOf(r4, '..') === 'op' && tagOf(r4, '4') === 'num', 'range 0..4 tokens not swallowed into float');
check(r4.flat.some(t => t.text === '|>' && t.tag === 'op'), 'pipe operator |>');

const r5 = tokenize('function f(): void {\n    if (true) {\n    }\n}');
check(parser.indent(parser.startState(), '}') === 0 && typeof parser.indent === 'function', 'indent rule function present');

check(typeof parser.token === 'function', 'language parser token function present');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
