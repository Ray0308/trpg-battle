'use strict';

// ブラウザ無しで確認できる範囲の静的チェック (ID 整合・外部依存なし・構文)。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const html = read('index.html');
const appJs = read('app.js');
const css = read('style.css');

test('index.html が参照するローカルファイルが存在する', () => {
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.includes('style.css'));
  assert.ok(refs.includes('battle-core.js'));
  assert.ok(refs.includes('app.js'));
  refs.forEach((ref) => assert.ok(fs.existsSync(path.join(ROOT, ref)), ref));
});

test('外部 CDN・外部リソースに依存しない', () => {
  assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\//i);
  assert.doesNotMatch(css, /@import|url\(\s*['"]?(?:https?:)?\/\//i);
  assert.doesNotMatch(appJs, /import\s|require\(/);
});

test('ページ側に GAS の実URL・スプレッドシートID・共有キーを埋め込まない', () => {
  for (const [name, text] of [['index.html', html], ['app.js', appJs]]) {
    assert.doesNotMatch(text, /macros\/s\/[A-Za-z0-9_-]{10,}/, name);
    assert.doesNotMatch(text, /script\.googleusercontent\.com/i, name);
    assert.doesNotMatch(text, /docs\.google\.com\/spreadsheets/i, name);
    assert.doesNotMatch(text, /AKfyc[A-Za-z0-9_-]+/, name);
  }
  assert.match(appJs, /gasUrl: '', gasId: '', gasKey: ''/);
  for (const id of ['gas-url', 'gas-id', 'gas-key']) {
    const tag = html.match(new RegExp('<input[^>]*id="' + id + '"[^>]*>'));
    assert.ok(tag, id);
    assert.doesNotMatch(tag[0], /\svalue="[^"]+"/, id);
  }
});

test('app.js が参照する要素 ID がすべて index.html に存在し、ID が重複しない', () => {
  const htmlIds = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(htmlIds).size, htmlIds.length, '重複 ID があります');
  const used = new Set([...appJs.matchAll(/byId\('([^']+)'\)/g)].map((m) => m[1]));
  assert.ok(used.size > 30);
  const missing = [...used].filter((id) => !htmlIds.includes(id));
  assert.deepEqual(missing, []);
});

test('ステータス編集欄の ID が app.js の規則 (ed-<stat>-<cur|max>) と一致する', () => {
  for (const stat of ['hp', 'mp', 'san']) {
    for (const kind of ['cur', 'max']) {
      assert.match(html, new RegExp('id="ed-' + stat + '-' + kind + '"'));
    }
    assert.match(html, new RegExp('data-stat="' + stat + '"'));
  }
});

test('いあキャラ取り込みUI (textarea・ボタン) が駒の追加パネルにあり、app.js から使われる', () => {
  const addPanel = html.slice(html.indexOf('<summary>駒の追加</summary>'), html.indexOf('id="editor-panel"'));
  const textarea = addPanel.match(/<textarea[^>]*id="ccfolia-json"[^>]*>/);
  assert.ok(textarea, 'ccfolia-json');
  assert.match(textarea[0], /placeholder="[^"]*いあキャラのココフォリア出力JSONを貼り付け/);
  assert.match(addPanel, /<button[^>]*id="btn-ccfolia-import"/);
  assert.match(appJs, /byId\('ccfolia-json'\)/);
  assert.match(appJs, /byId\('btn-ccfolia-import'\)/);
  assert.match(appJs, /C\.parseCcfoliaCharacters\(/);
});

test('JS ファイルが構文エラーなくパースできる', () => {
  for (const f of ['app.js', 'battle-core.js', path.join('gas', 'battle-state.gs')]) {
    assert.doesNotThrow(() => new vm.Script(read(f), { filename: f }), f);
  }
});
