// TinyPHP 语言模式（StreamLanguage 高亮 + 补全），词表来自 vscode-tinyphp 提取的 lang-data.json。
// 本模块不依赖 window/document，可在 Node 中直接做单元测试。
import { StreamLanguage, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { autocompletion, snippet } from '@codemirror/autocomplete';
import data from './lang-data.json' with { type: 'json' };

const kwDocs = data.keywords || {};
const fnDocs = data.functions || {};
const preDocs = data.preprocessor || {};
const builtinTypes = new Set(data.types || []);

const kwSet = new Set();       // 非 Type / 非 Constant 的关键字
const constSet = new Set();    // category === 'Constant'（含 true/false/null/TPHP_*）
for (const [w, doc] of Object.entries(kwDocs)) {
  if (doc.category === 'Type') continue;
  if (doc.category === 'Constant') { constSet.add(w); continue; }
  kwSet.add(w);
}

const CONTROL_WORDS = new Set(['if', 'else', 'for', 'as', 'in', 'match', 'break', 'continue', 'goto', 'return', 'or']);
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

    // 成员访问 / 类型与引用符号 / 复合运算符
    if (stream.match(/^(?:\?->|->|::)/)) {
      state.ctx = 'member';
      return 'op';
    }
    if (stream.match(/^\((?:int|string|float|bool|i8|i16|i32|i64|u8|u16|u32|u64|f32|f64|voidptr|C_[A-Za-z_]\w*)\)(?=\s*[\w$("'\\])/)) {
      state.ctx = null;
      return 'op';
    }
    let om = stream.match(/^(?:\|>|##|\.\.\.|\.\.(?!\.)|=>|==|!=|<=|>=|\+=|-=|\*=|\/=|%=|\+\+|--|&&|\|\||!in\b|!in(?=\s))/);
    if (om) {
      state.ctx = null;
      return om[0] === '!in' || om[0].startsWith('!in') ? 'kw' : 'op';
    }
    const mSym = stream.match(/^[!?:+\-*/%=&|<>]+/);
    if (mSym) {
      const txt = mSym[0];
      if (state.ctx === 'colon' && /^[!?]$/.test(txt)) {
        return 'op'; // 保留 : 后的 !T / ?T 上下文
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

      if (kwSet.has(w)) {
        if (DECL_KW.has(w)) state.ctx = 'class';
        else if (w === 'function') state.ctx = 'func';
        else if (TYPE_CTX_WORDS.has(w)) state.ctx = 'type';
        else state.ctx = null;
        return CONTROL_WORDS.has(w) ? 'ctrl' : 'kw';
      }
      if (builtinTypes.has(w)) {
        state.ctx = null;
        return 'type';
      }
      if (constSet.has(w) || w === 'ERR') {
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

      if (w.includes('\\') && !w.endsWith('\\')) {
        return w.endsWith('\\') ? 'ns' : 'clsName';
      }
      if (w.includes('\\') && stream.match(/^\s*\(/, false)) {
        return 'fnName';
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
      line: data.languageConfig?.comments?.lineComment || '//',
      block: {
        open: (data.languageConfig?.comments?.blockComment || ['/*', '*/'])[0],
        close: (data.languageConfig?.comments?.blockComment || ['/*', '*/'])[1],
      },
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

// ---------------------------------------------------------------------------
// 补全：vscode-tinyphp keywordDocs / functionDocs / constants / preprocessor / snippets
// ---------------------------------------------------------------------------

// 将 LSP 片段模板转为 CM6 snippet() 模板（处理 choice、LSP 转义与裸 $n 占位符）
export function lspToCmSnippet(body) {
  let s = String(body);
  // ${2|int,string|} choice → 默认首项 ${2:int}
  s = s.replace(/\$\{(\d+)\|([^|}]*(?:\|[^}]*)?)\|\}/g, (_m, num, opts) => {
    const first = opts.split(',')[0] || '';
    return '${' + num + ':' + first + '}';
  });
  s = s.replace(/\$\{0:\$\{?0?\}?\}|\$\{0:\$1\}/g, '${0}');
  // LSP 反斜杠转义（\\ \$ \} \{）→ 字面字符
  s = s.replace(/\\([\\$}])/g, '$1');
  // 裸 $0 / $1（非 ${...} 内）转 ${0}/${1}
  s = s.replace(/\$([0-9]+)/g, '${$1}');
  return s;
}

export function lspBodyToPreview(body) {
  let s = String(body);
  s = s.replace(/\$\{(\d+)\|([^|}]*)\|\}/g, (_m, _n, opts) => opts.split(',')[0] || '');
  s = s.replace(/\$\{\d+:?([^}]*)\}/g, '$1').replace(/\$\{\d*\}/g, '');
  s = s.replace(/\\([\\$}])/g, '$1');
  s = s.replace(/\$[0-9]+/g, '');
  return s;
}

function buildStaticOptionList() {
  const map = new Map();
  const put = (opt) => { if (!map.has(opt.label)) map.set(opt.label, opt); };

  for (const [word, doc] of Object.entries(kwDocs)) {
    if (doc.category === 'Type') {
      put({ label: word, type: 'type', detail: 'TinyPHP Type', info: doc.description });
    } else if (doc.category === 'Constant') {
      put({ label: word, type: 'constant', detail: '常量', info: doc.description });
    } else {
      put({ label: word, type: 'keyword', detail: `TinyPHP ${doc.category}`, info: doc.description });
    }
  }

  for (const [name, doc] of Object.entries(fnDocs)) {
    const params = (doc.params || []).map(p => p.name + (p.description ? ' — ' + p.description : '')).join('\n');
    put({
      label: name,
      type: 'function',
      detail: doc.signature || '内置函数',
      info: doc.description + (params ? '\n参数：\n' + params : ''),
      apply: snippet(name + '(${})'),
    });
  }

  for (const [label, desc] of Object.entries(preDocs)) {
    put({ label, type: 'keyword', detail: '预处理指令', info: desc, boost: -1 });
  }

  for (const s of data.snippets || []) {
    const body = lspToCmSnippet(s.body);
    const applyFn = snippet(body);
    if (map.has(s.prefix)) {
      // 与关键字同名（如 if/for/function）：合并为「关键字说明 + 回车展开完整骨架片段」
      const prev = map.get(s.prefix);
      map.set(s.prefix, {
        ...prev,
        detail: (prev.detail || '') + ' · 片段',
        info: (prev.info ? prev.info + '\n\n' : '') + '片段：' + s.title,
        apply: applyFn,
        boost: (prev.boost || 0) + 1,
      });
    } else {
      map.set(s.prefix, { label: s.prefix, type: 'text', detail: '片段 · ' + s.title, info: lspBodyToPreview(s.body), apply: applyFn });
    }
  }

  return Array.from(map.values());
}

const STATIC_OPTIONS = buildStaticOptionList();

function collectLocalSymbols(docText) {
  const fns = [], classes = [], vars = [];
  const seenVar = new Set();
  for (const m of docText.matchAll(/\bfunction\s+([A-Za-z_]\w*)/g)) fns.push(m[1]);
  for (const m of docText.matchAll(/\b(?:class|struct|interface|enum)\s+([A-Za-z_]\w*)/g)) classes.push(m[1]);
  for (const m of docText.matchAll(/\$[A-Za-z_]\w*/g)) {
    if (!seenVar.has(m[0])) { seenVar.add(m[0]); vars.push(m[0]); }
  }
  return { fns, classes, vars };
}

export function tpCompletionSource(context) {
  // $变量名补全（本文件出现的变量）
  const vMatch = context.matchBefore(/\$[A-Za-z_]\w*/);
  if (vMatch && (vMatch.text.length >= 2 || context.explicit)) {
    const { vars } = collectLocalSymbols(context.state.doc.toString());
    return {
      from: vMatch.from,
      options: vars.map(v => ({ label: v, type: 'variable', detail: '本文件变量' })),
      validFor: /^\$[A-Za-z_]*$/,
    };
  }

  // # 预处理指令补全
  const pMatch = context.matchBefore(/#[A-Za-z_]*/);
  if (pMatch) {
    const list = Object.entries(preDocs).map(([label, desc]) => ({
      label, type: 'keyword', detail: '预处理指令', info: desc,
    })).concat([{ label: '#[export]', type: 'keyword', detail: '导出函数标注', apply: snippet('#[export("${}")]') }]);
    return { from: pMatch.from, options: list, validFor: /^#?[A-Za-z_]*$/ };
  }

  const word = context.matchBefore(/[A-Za-z_]\w*/);
  if (!word) {
    return context.explicit ? { from: context.pos, options: STATIC_OPTIONS.filter(o => !o.label.startsWith('#')), validFor: /^\w*$/ } : null;
  }

  const local = collectLocalSymbols(context.state.doc.toString());
  const localOptions = [];
  const existingLabels = new Set(STATIC_OPTIONS.map(o => o.label));
  for (const f of local.fns) {
    if (!existingLabels.has(f) && f !== 'main') localOptions.push({ label: f, type: 'function', detail: '本文件函数' });
  }
  for (const c of local.classes) {
    if (!existingLabels.has(c)) localOptions.push({ label: c, type: 'class', detail: '本文件类型' });
  }
  const opts = STATIC_OPTIONS.filter(o => !o.label.startsWith('#')).concat(localOptions);
  return { from: word.from, options: opts, validFor: /^\w*$/ };
}

export const tinyphpCompletion = autocompletion({
  override: [tpCompletionSource],
  activateOnTyping: true,
  maxRenderedOptions: 50,
});
