import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, highlightActiveLine, rectangularSelection } from '@codemirror/view';
import { EditorState, Prec, Compartment } from '@codemirror/state';
import { StreamLanguage, HighlightStyle, syntaxHighlighting, bracketMatching, indentOnInput } from '@codemirror/language';
import { history, indentWithTab, defaultKeymap as cmdKeymap, historyKeymap } from '@codemirror/commands';
import { tags } from '@lezer/highlight';

const tpKeywords = new Set([
  'function', 'return', 'if', 'else', 'elseif', 'for', 'in', 'as', 'match', 'break', 'continue',
  'use', 'namespace', 'class', 'struct', 'interface', 'enum', 'case', 'public', 'private', 'protected',
  'static', 'new', 'self', 'parent', 'true', 'false', 'null', 'const', 'extern', 'or', 'and', 'xor',
  'fn', 'instanceof', 'is', 'typeof'
]);
const tpTypes = new Set([
  'int', 'string', 'bool', 'float', 'void', 'i8', 'i16', 'i32', 'i64', 'u8', 'u16', 'u32', 'u64',
  'f32', 'f64', 'voidptr', 'cfun'
]);

const stringRe = new RegExp('^"(?:[^"\\\\]|\\\\.)*"?');
const sqStringRe = new RegExp("^'(?:[^'\\\\]|\\\\.)*'?");
const idRe = new RegExp('^[A-Za-z_\\\\][A-Za-z0-9_\\\\]*');

const tinyphp = StreamLanguage.define({
  startState() { return { inBlock: false }; },
  token(stream, state) {
    if (state.inBlock) {
      if (stream.match(/^.*?\*\//)) { state.inBlock = false; return 'comment'; }
      stream.next(); return 'comment';
    }
    if (stream.eatSpace()) return null;
    if (stream.match(/^\/\/.*$/)) return 'comment';
    if (stream.match(/^\/\*/)) { state.inBlock = true; return 'comment'; }
    if (stream.match(/^#(include|flag|if|elseif|else|endif|pkgconfig)\b/)) return 'meta';
    if (stream.match(/^<<<['"]?[A-Za-z_]+['"]?/)) return 'string';
    if (stream.match(stringRe)) return 'string';
    if (stream.match(sqStringRe)) return 'string';
    if (stream.match(/^\$[A-Za-z_][A-Za-z0-9_]*/)) return 'variableName';
    if (stream.match(/^-?\d+(\.\d+)?\b/)) return 'number';
    const m = stream.match(idRe);
    if (m) {
      const w = m[0];
      if (tpKeywords.has(w)) return 'keyword';
      if (tpTypes.has(w)) return 'typeName';
      if (/^C_/.test(w)) return 'atom';
      return 'variableName';
    }
    stream.match(/^[+\-*\/%=&|^~!<>:?.]+/) || stream.next();
    return 'operator';
  }
});

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#c792ea' },
  { tag: tags.typeName, color: '#7dcfff' },
  { tag: tags.string, color: '#9ece6a' },
  { tag: tags.comment, color: '#7f8c98', fontStyle: 'italic' },
  { tag: tags.number, color: '#ff9e64' },
  { tag: tags.variableName, color: '#e5e9f0' },
  { tag: tags.operator, color: '#89ddff' },
  { tag: tags.meta, color: '#e0af68' },
  { tag: tags.atom, color: '#f7768e' }
]);

const theme = EditorView.theme({
  '&': { color: '#e5e9f0', backgroundColor: '#1b1d28', fontSize: '14px', height: '100%' },
  '.cm-content': { fontFamily: 'Consolas, "Cascadia Code", "JetBrains Mono", monospace', padding: '10px 0' },
  '.cm-gutters': { backgroundColor: '#1b1d28', color: '#565f89', border: 'none', paddingLeft: '6px' },
  '.cm-activeLineGutter': { backgroundColor: '#232636', color: '#c0caf5' },
  '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.04)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'rgba(86,156,214,0.28) !important' },
  '.cm-cursor': { borderLeftColor: '#e5e9f0' },
  '.cm-selectionMatch': { backgroundColor: 'rgba(86,156,214,0.15)' }
}, { dark: true });

let view = null;
let onChangeCb = null;
let runShortcutCb = null;

const roComp = new Compartment();

const basicSetup = [
  roComp.of([EditorState.readOnly.of(false), EditorView.editable.of(true)]),
  lineNumbers(),
  highlightSpecialChars(),
  history(),
  drawSelection(),
  highlightActiveLine(),
  highlightActiveLineGutter(),
  bracketMatching(),
  indentOnInput(),
  rectangularSelection(),
  tinyphp,
  syntaxHighlighting(highlight),
  theme,
  EditorView.lineWrapping,
  Prec.highest(keymap.of([
    { key: 'Mod-Enter', run: () => { if (runShortcutCb) runShortcutCb(); return true; } },
    { key: 'Mod-s', run: () => { if (window.tphpShareLink) window.tphpShareLink(); return true; } }
  ])),
  keymap.of([...cmdKeymap, ...historyKeymap, indentWithTab])
];

window.TPEditor = {
  init(el, initial, onChange, onRun) {
    onChangeCb = onChange;
    runShortcutCb = onRun;
    view = new EditorView({
      state: EditorState.create({
        doc: initial,
        extensions: [
          ...basicSetup,
          EditorView.updateListener.of(u => {
            if (u.docChanged && onChangeCb) onChangeCb(u.state.doc.toString());
          })
        ]
      }),
      parent: el
    });
  },
  getValue() { return view ? view.state.doc.toString() : ''; },
  setValue(text) {
    if (!view) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  },
  setReadOnly(ro) {
    if (!view) return;
    view.dispatch({ effects: roComp.reconfigure([EditorState.readOnly.of(!!ro), EditorView.editable.of(!ro)]) });
  },
  isReadOnly() { return view ? view.state.readOnly : false; }
};
