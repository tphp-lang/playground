import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, highlightActiveLine, rectangularSelection } from '@codemirror/view';
import { EditorState, Prec, Compartment } from '@codemirror/state';
import { syntaxHighlighting, bracketMatching, indentOnInput, indentUnit } from '@codemirror/language';
import { history, indentWithTab, defaultKeymap as cmdKeymap, historyKeymap, indentMore, indentLess } from '@codemirror/commands';
import { closeBrackets, closeBracketsKeymap, completionKeymap, startCompletion } from '@codemirror/autocomplete';
import { tinyphpLanguage, tinyphpHighlight, tinyphpCompletion } from './lang.js';

const theme = EditorView.theme({
  '&': { color: '#e5e9f0', backgroundColor: '#1b1d28', fontSize: '14px', height: '100%' },
  '.cm-content': { fontFamily: 'Consolas, "Cascadia Code", "JetBrains Mono", monospace', padding: '10px 0', caretColor: '#e5e9f0' },
  '.cm-gutters': { backgroundColor: '#1b1d28', color: '#565f89', border: 'none', paddingLeft: '6px' },
  '.cm-activeLineGutter': { backgroundColor: '#232636', color: '#c0caf5' },
  '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.04)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'rgba(86,156,214,0.28) !important' },
  '.cm-cursor': { borderLeftColor: '#e5e9f0' },
  '.cm-selectionMatch': { backgroundColor: 'rgba(86,156,214,0.15)' },
  '.cm-matchingBracket': { backgroundColor: 'rgba(130,170,255,0.22)', outline: '1px solid rgba(130,170,255,0.45)' },
  // 补全弹窗与说明面板（暗色）
  '.cm-tooltip.cm-tooltip-autocomplete': { backgroundColor: '#202330', border: '1px solid #3a3f58', borderRadius: '6px' },
  '.cm-tooltip-autocomplete ul': { fontFamily: 'Consolas, "Cascadia Code", monospace', fontSize: '13px' },
  '.cm-tooltip-autocomplete ul li': { padding: '2px 8px' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: '#2f4f8f', color: '#ffffff' },
  '.cm-completionDetail': { color: '#8b93ab', fontStyle: 'normal', marginLeft: '1em', fontSize: '11px' },
  '.cm-completionMatchedText': { color: '#7dcfff', textDecoration: 'none', fontWeight: '600' },
  '.cm-completionInfo': { backgroundColor: '#171924', borderLeft: '1px solid #2a2d3d', color: '#c8d0e0', padding: '8px 10px', maxWidth: '420px', whiteSpace: 'pre-wrap', fontFamily: '"Segoe UI", "PingFang SC", sans-serif', fontSize: '12px', lineHeight: '1.5' },
}, { dark: true });

const roComp = new Compartment();

let view = null;
let onChangeCb = null;
let runShortcutCb = null;

const basicSetup = [
  roComp.of([EditorState.readOnly.of(false), EditorView.editable.of(true)]),
  indentUnit.of('    '),
  lineNumbers(),
  highlightSpecialChars(),
  history(),
  drawSelection(),
  highlightActiveLine(),
  highlightActiveLineGutter(),
  bracketMatching(),
  closeBrackets(),
  indentOnInput(),
  rectangularSelection(),
  tinyphpLanguage,
  syntaxHighlighting(tinyphpHighlight),
  tinyphpCompletion,
  theme,
  EditorView.lineWrapping,
  Prec.highest(keymap.of([
    { key: 'Mod-Enter', run: () => { if (runShortcutCb) runShortcutCb(); return true; } },
    { key: 'Mod-s', run: () => { if (window.tphpShareLink) window.tphpShareLink(); return true; } }
  ])),
  keymap.of([...closeBracketsKeymap, ...completionKeymap, ...cmdKeymap, ...historyKeymap, { key: 'Mod-[', run: indentLess }, { key: 'Mod-]', run: indentMore }, indentWithTab])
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
  insertAtCursor(text) {
    if (!view) return;
    const sel = view.state.selection.main;
    view.dispatch({ changes: { from: sel.from, to: sel.to, insert: text }, selection: { anchor: sel.from + text.length } });
  },
  setCursor(pos) {
    if (!view) return;
    const p = Math.max(0, Math.min(view.state.doc.length, pos));
    view.dispatch({ selection: { anchor: p } });
  },
  openCompletion() {
    if (!view) return false;
    return startCompletion(view);
  },
  focus() {
    if (view) view.focus();
  },
  setReadOnly(ro) {
    if (!view) return;
    view.dispatch({ effects: roComp.reconfigure([EditorState.readOnly.of(!!ro), EditorView.editable.of(!ro)]) });
  },
  isReadOnly() { return view ? view.state.readOnly : false; }
};
