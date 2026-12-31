// TinyPHP 轻量语法高亮（StreamLanguage），词表对齐 TinyPHP 规范与 vscode-tinyphp 分类。
// 只做高亮，不含补全/片段引擎；不依赖 window/document，可在 Node 中直接做单元测试。
import { StreamLanguage, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';

// 关键字（name-first 规范 01~18 章；含声明修饰符与 const/var、or 兜底、goto 等）
const KW_DECL = new Set([
  'function', 'fn', 'var', 'const', 'class', 'struct', 'interface', 'enum', 'case',
  'namespace', 'use', 'as', 'self', 'parent', 'public', 'protected', 'private', 'static',
  'extends', 'implements', 'new', 'instanceof', '__construct', '__destruct', 'extern',
]);
const KW_CTRL = new Set([
  'if', 'else', 'for', 'match', 'break', 'continue', 'goto', 'return', 'or',
]);
const BUILTIN_TYPES = new Set([
  'bool', 'string', 'i8', 'i16', 'i32', 'i64', 'u8', 'u16', 'u32', 'u64', 'int',
  'f32', 'f64', 'float', 'void', 'voidptr', 'cfun',
]);
const ATOMS = new Set([
  'true', 'false', 'null', 'ERR', 'TPHP_VERSION', 'TPHP_ROOT', 'TPHP_LIB', 'TPHP_USE',
  'TPHP_VENDOR', 'PATH_SEP', 'TPHP_OS', 'TPHP_ARCH',
]);

const TYPE_CTX_WORDS = new Set(['new', 'extends', 'implements', 'instanceof']);
const DECL_KW = new Set(['class', 'struct', 'interface', 'enum']);

const stringRe = /^"(?:[^"\\]|\\.)*"?/;
const sqStringRe = /^'(?:[^'\\]|\\.)*'?/;
const charRe = /^`(?:[^`\\]|\\.)*`?/;
const heredocRe = /^<<<[ \t]*'?([A-Za-z_][A-Za-z0-9_]*)'?[ \t]*$/;
const idRe = /^\\?[A-Za-z_][A-Za-z0-9_\\]*/;
const numRe = /^(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*|0[bB][01](?:_?[01])*|\d(?:_?\d)*(?:\.(?!\.)[0-9_]*)?(?:[eE][+-]?\d(?:_?\d)*)?)/;

const tokenTable = {
  kw: tags.keyword,
  ctrl: tags.controlKeyword,
  type: tags.typeName,
  str: tags.string,
  comm: tags.comment,
  num: tags.number,
  atom: tags.atom,
  meta: tags.meta,
  op: tags.operator,
  var: tags.variableName,
  fnName: tags.function(tags.variableName),
  clsName: tags.className,
  prop: tags.propertyName,
  ns: tags.namespace,
};

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const tinyphpLanguage = StreamLanguage.define({
  name: 'tinyphp',
  startState() {
    return { inBlock: false, heredoc: null, ctx: null, depth: 0 };
  },
  blankLine(state) {
    state.ctx = null;
  },
  token(stream, state) {
    if (state.inBlock) {
      if (stream.match(/^.*?\*\//)) state.inBlock = false;
      else stream.skipToEnd();
      return 'comm';
    }
    if (state.heredoc) {
      const tag = state.heredoc;
      if (stream.sol() && stream.match(new RegExp('^' + escapeRegExp(tag) + '(?![A-Za-z0-9_])'))) {
        state.heredoc = null;
      } else {
        stream.skipToEnd();
      }
      return 'str';
    }

    if (stream.sol()) state.ctx = null;
    if (stream.eatSpace()) return null;

    // 预处理指令与导出标注
    if (stream.match(/^#\[\s*export\b[^\]]*\]/)) { state.ctx = null; return 'meta'; }
    if (stream.match(/^#include\b/)) { state.ctx = 'include'; return 'meta'; }
    if (stream.match(/^#(?:flag|pkgconfig|if|elseif|else)\b/)) { state.ctx = null; return 'meta'; }

    if (state.ctx === 'include') {
      if (stream.match(/^<[^>\n]*>/) || stream.match(stringRe)) {
        state.ctx = null;
        return 'str';
      }
      state.ctx = null;
    }

    // 注释
    if (stream.match(/^\/\/.*$/)) { state.ctx = null; return 'comm'; }
    if (stream.match(/^\/\*/)) {
      if (stream.match(/^.*?\*\//)) { /* 单行块注释闭合 */ }
      else { state.inBlock = true; stream.skipToEnd(); }
      return 'comm';
    }

    // 字符串 / heredoc 起始 / 字符字面量
    let hm;
    if ((hm = stream.match(heredocRe))) {
      state.heredoc = hm[1];
      state.ctx = null;
      return 'str';
    }
    if (stream.match(stringRe) || stream.match(sqStringRe) || stream.match(charRe)) {
      return 'str';
    }

    // 变量
    if (stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*/)) {
      state.ctx = null;
      return 'var';
    }

    // 数字（注意 0..4 范围不被浮点吞点）
    if (stream.match(numRe)) {
      state.ctx = null;
      return 'num';
    }

    // 成员访问 / 类型转换与运算符
    if (stream.match(/^(?:\?->|->|::)/)) {
      state.ctx = 'member';
      return 'op';
    }
    if (stream.match(/^\((?:int|string|float|bool|i8|i16|i32|i64|u8|u16|u32|u64|f32|f64|voidptr|C_[A-Za-z_]\w*)\)(?=\s*[\w$("'\\])/)) {
      state.ctx = null;
      return 'op';
    }
    if (stream.match(/^(?:\|>|##|\.\.\.|\.\.(?!\.)|=>|==|!=|<=|>=|\+=|-=|\*=|\/=|%=|\+\+|--|&&|\|\||!in\b)/)) {
      state.ctx = null;
      return 'op';
    }
    const mSym = stream.match(/^[!?:+\-*/%=&|<>]+/);
    if (mSym) {
      const txt = mSym[0];
      if (state.ctx === 'colon' && /^[!?]$/.test(txt)) {
        return 'op'; // 保留 : 后的 !T / ?T 类型上下文
      }
      state.ctx = txt.includes(':') ? 'colon' : null;
      return 'op';
    }

    // 标识符（含反斜杠命名空间路径）
    const m = stream.match(idRe);
    if (m) {
      const w = m[0];
      const ctx = state.ctx;

      if (ctx === 'class') { state.ctx = null; return 'clsName'; }
      if (ctx === 'func') { state.ctx = null; return 'fnName'; }
      if (ctx === 'type') { state.ctx = null; return 'type'; }

      if (KW_DECL.has(w) || KW_CTRL.has(w)) {
        if (DECL_KW.has(w)) state.ctx = 'class';
        else if (w === 'function') state.ctx = 'func';
        else if (TYPE_CTX_WORDS.has(w)) state.ctx = 'type';
        else state.ctx = null;
        return KW_CTRL.has(w) ? 'ctrl' : 'kw';
      }
      if (BUILTIN_TYPES.has(w)) {
        state.ctx = null;
        return 'type';
      }
      if (ATOMS.has(w)) {
        state.ctx = null;
        return 'atom';
      }
      if (w.startsWith('C_') && w.length > 2) {
        state.ctx = null;
        return 'atom';
      }
      if (/^[A-Z][A-Z0-9_]*$/.test(w)) {
        state.ctx = null;
        return 'atom';
      }

      if (ctx === 'member') {
        state.ctx = null;
        return 'prop';
      }
      if (ctx === 'colon') {
        state.ctx = null;
        if (/^[A-Z\\]/.test(w)) return 'type';
      }

      if (w.includes('\\') && stream.match(/^\s*\(/, false)) {
        return 'fnName';
      }
      if (w.includes('\\')) {
        return 'clsName';
      }
      if (stream.match(/^\s*::/, false) || (/^[A-Z]/.test(w) && stream.match(/^\s*\{/, false))) {
        return 'clsName';
      }
      if (stream.match(/^\s*\(/, false)) {
        return 'fnName';
      }
      return 'var';
    }

    // 标点与分隔符
    const ch = stream.next();
    if (ch === '{') { state.depth++; state.ctx = null; }
    else if (ch === '}') { state.depth = Math.max(0, state.depth - 1); state.ctx = null; }
    else if (ch === ';') { state.ctx = null; }
    return null;
  },
  indent(state, textAfter) {
    let d = state.depth || 0;
    if (/^\s*[\}\]]/.test(textAfter)) d = Math.max(0, d - 1);
    return d * 4;
  },
  languageData: {
    commentTokens: {
      line: '//',
      block: { open: '/*', close: '*/' },
    },
    closeBrackets: { brackets: ['(', '[', '{', '"', "'"], before: ')]}:;>' },
  },
  tokenTable,
});

export const tinyphpHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#c792ea' },
  { tag: tags.controlKeyword, color: '#c792ea' },
  { tag: tags.typeName, color: '#7dcfff' },
  { tag: tags.string, color: '#9ece6a' },
  { tag: tags.comment, color: '#7f8c98', fontStyle: 'italic' },
  { tag: tags.number, color: '#ff9e64' },
  { tag: tags.variableName, color: '#e5e9f0' },
  { tag: tags.operator, color: '#89ddff' },
  { tag: tags.meta, color: '#e0af68' },
  { tag: tags.atom, color: '#f7768e' },
  { tag: tags.function(tags.variableName), color: '#82aaff' },
  { tag: tags.className, color: '#7dcfff' },
  { tag: tags.propertyName, color: '#73daca' },
  { tag: tags.namespace, color: '#89ddff' },
]);
