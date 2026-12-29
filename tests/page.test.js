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
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1].split('?')[0]);
  assert.ok(refs.includes('style.css'));
  assert.ok(refs.includes('battle-core.js'));
  assert.ok(refs.includes('app.js'));
  refs.forEach((ref) => assert.ok(fs.existsSync(path.join(ROOT, ref)), ref));
});

test('キャッシュ対策: css/js 参照に同じ版クエリが付き、meta と app.js の APP_VERSION と一致する', () => {
  const meta = html.match(/<meta name="app-version" content="([^"]+)">/);
  assert.ok(meta, 'meta app-version');
  const version = meta[1];
  assert.match(version, /^[0-9A-Za-z.-]+$/);
  for (const file of ['style.css', 'battle-core.js', 'app.js']) {
    const re = new RegExp('(?:src|href)="' + file.replace('.', '\\.') + '(\\?[^"]*)?"', 'g');
    const found = [...html.matchAll(re)];
    assert.equal(found.length, 1, file);
    assert.equal(found[0][1], '?v=' + version, file);
  }
  assert.match(appJs, new RegExp("var APP_VERSION = '" + version + "';"));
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
  const used = new Set([...appJs.matchAll(/\b(?:byId|on)\('([^']+)'/g)].map((m) => m[1]));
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

test('いあキャラ取り込みの結果欄が取り込みボタンの直後にあり、読み上げ対象になっている', () => {
  const afterButton = html.slice(html.indexOf('id="btn-ccfolia-import"'));
  const next = afterButton.slice(afterButton.indexOf('</div>') + 6).trimStart();
  assert.match(next, /^<div class="import-result" id="ccfolia-result" role="status" aria-live="polite" hidden><\/div>/);
  assert.match(css, /\.import-result\[hidden\]\s*\{\s*display:\s*none;/);
});

test('駒の削除・除外: 行動順の行ボタンと編集パネルの導線がある', () => {
  for (const act of ['delete', 'exclude', 'include', 'up', 'down']) {
    assert.match(appJs, new RegExp("orderButton\\('" + act + "'"), act);
  }
  assert.match(html, /id="ed-delete"/);
  assert.match(html, /id="ed-exclude"/);
  assert.match(html, /id="order-excluded-note"/);
  assert.match(appJs, /window\.confirm\('「' \+ p\.name \+ '」を削除しますか？/);
});

test('射程・予告範囲はどちらも赤の点滅アニメーション (射程を青固定にしない)', () => {
  const range = css.match(/\.cell\.range\s*\{([^}]*)\}/);
  const warn = css.match(/\.cell\.warn\s*\{([^}]*)\}/);
  assert.ok(range && warn);
  assert.match(range[1], /animation:\s*blink-range\b[^;]*infinite/);
  assert.match(warn[1], /animation:\s*blink-warn\b[^;]*infinite/);
  assert.match(range[1], /rgba\(217, 68, 59,/);
  assert.doesNotMatch(range[1], /74, 143, 224|120, 180, 255/);
  assert.match(css, /@keyframes blink-range\s*\{[^}]*opacity/);
});

test('JS ファイルが構文エラーなくパースできる', () => {
  for (const f of ['app.js', 'battle-core.js', path.join('gas', 'battle-state.gs')]) {
    assert.doesNotThrow(() => new vm.Script(read(f), { filename: f }), f);
  }
});

test('移動UX: 移動範囲レイヤー・タップ移動・フローティングUndoの導線がある', () => {
  assert.match(html, /id="move-layer"/);
  assert.match(html, /id="move-radius"/);
  assert.match(html, /id="btn-undo-float"/);
  assert.match(appJs, /function renderMoveLayer\(\)/);
  assert.match(appJs, /function moveSelectedTo\(cell\)/);
  assert.match(appJs, /btn-undo-float/);
  assert.match(css, /\.cell\.move-range\s*\{/);
  assert.match(css, /@media \(pointer: coarse\)/);
});
