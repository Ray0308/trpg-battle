'use strict';

// GAS 雛形を Node の vm 上で、SpreadsheetApp 等の簡易モックを使って動作確認する。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const GAS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'gas', 'battle-state.gs'), 'utf8');

const TEST_SPREADSHEET_ID = 'test-spreadsheet-id';
const TEST_KEY = 'secret-for-test';
const DEFAULT_PROPS = { SPREADSHEET_ID: TEST_SPREADSHEET_ID, BATTLE_KEY: TEST_KEY };

/** スプレッドシートの入力時の挙動 (先頭 ' は文字列扱いで除去、= は数式) を最低限まねる。 */
function storeValue(v) {
  if (typeof v === 'string' && v.startsWith("'")) return v.slice(1);
  if (typeof v === 'string' && v.startsWith('=')) return '#ERROR!';
  return v;
}

class MockSheet {
  constructor(name) {
    this.name = name;
    this.rows = [];
  }
  appendRow(row) {
    this.rows.push(row.map(storeValue));
  }
  getLastRow() {
    return this.rows.length;
  }
  getDataRange() {
    return { getValues: () => this.rows.map((r) => r.slice()) };
  }
  getRange(row, col, numRows, numCols) {
    return {
      getValues: () => {
        const out = [];
        for (let i = 0; i < numRows; i++) {
          const src = this.rows[row - 1 + i] || [];
          const vals = [];
          for (let j = 0; j < numCols; j++) vals.push(src[col - 1 + j] === undefined ? '' : src[col - 1 + j]);
          out.push(vals);
        }
        return out;
      },
      setValues: (values) => {
        assert.equal(values.length, numRows);
        values.forEach((vals, i) => {
          assert.equal(vals.length, numCols);
          const target = this.rows[row - 1 + i];
          vals.forEach((v, j) => { target[col - 1 + j] = storeValue(v); });
        });
      }
    };
  }
}

/**
 * @param {object} props スクリプトプロパティ
 * @param {object} [options]
 * @param {Record<string, any[][]>} [options.existingSheets] 既存シート名 → 行データ (よこふぉりあ側のシートを想定)
 * @param {boolean} [options.openFails] openById が失敗する状況を再現する
 */
function createContext(props = DEFAULT_PROPS, options = {}) {
  const sheets = {};
  const order = [];
  for (const [name, rows] of Object.entries(options.existingSheets || {})) {
    const sheet = new MockSheet(name);
    sheet.rows = rows.map((r) => r.slice());
    sheets[name] = sheet;
    order.push(name);
  }
  const insertCalls = [];
  const ss = {
    getSheetByName: (n) => sheets[n] || null,
    getNumSheets: () => order.length,
    insertSheet: (n, index) => {
      insertCalls.push({ name: n, index });
      order.splice(index === undefined ? order.length : index, 0, n);
      return (sheets[n] = new MockSheet(n));
    }
  };
  const openByIdCalls = [];
  const lockCalls = { wait: 0, release: 0 };
  const context = {
    SpreadsheetApp: {
      getActiveSpreadsheet: () => { throw new Error('getActiveSpreadsheet must not be used'); },
      openById: (id) => {
        openByIdCalls.push(id);
        if (options.openFails) throw new Error('Exception: not found');
        return ss;
      }
    },
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null) })
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => { lockCalls.wait++; },
        releaseLock: () => { lockCalls.release++; }
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (text) => ({
        text,
        mime: null,
        setMimeType(m) { this.mime = m; return this; }
      })
    }
  };
  vm.createContext(context);
  vm.runInContext(GAS_SOURCE, context, { filename: 'battle-state.gs' });
  return { context, sheets, order, insertCalls, openByIdCalls, lockCalls };
}

function post(ctx, body) {
  const out = ctx.context.doPost({ postData: { contents: JSON.stringify(body) } });
  assert.equal(out.mime, 'application/json');
  return JSON.parse(out.text);
}

function get(ctx, parameter) {
  return JSON.parse(ctx.context.doGet({ parameter }).text);
}

const sampleState = {
  version: 1,
  board: { cols: 12, rows: 10, cellSize: 56, background: '' },
  pieces: [{ id: 'p1', name: '探索者', memo: '=SUM(A1) +1 -2 @x' }],
  order: ['p1'],
  round: 3
};

test('GAS: ping', () => {
  const ctx = createContext();
  assert.deepEqual(get(ctx, {}), { ok: true, service: 'trpg-battle', version: 1 });
});

test('GAS: ping はスクリプトプロパティ未設定でも応答する (デプロイ確認用)', () => {
  const ctx = createContext({});
  assert.deepEqual(get(ctx, { action: 'ping' }), { ok: true, service: 'trpg-battle', version: 1 });
});

test('GAS: 保存して読込すると同じ状態が返り、版が増える', () => {
  const ctx = createContext();
  const r1 = post(ctx, { action: 'save', id: '001', key: TEST_KEY, state: sampleState });
  assert.equal(r1.ok, true);
  assert.equal(r1.revision, 1);
  const r2 = post(ctx, { action: 'save', id: '001', key: TEST_KEY, state: { ...sampleState, round: 4 } });
  assert.equal(r2.revision, 2);

  const loaded = post(ctx, { action: 'load', id: '001', key: TEST_KEY });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.revision, 2);
  assert.equal(loaded.state.round, 4);
  assert.equal(loaded.state.pieces[0].memo, sampleState.pieces[0].memo);
  assert.equal(loaded.updatedAt, r2.updatedAt);

  const viaGet = get(ctx, { action: 'load', id: '001', key: TEST_KEY });
  assert.equal(viaGet.state.round, 4);

  assert.equal(ctx.sheets.battle_state.rows.length, 2); // 見出し + 1 行
  assert.equal(ctx.sheets.battle_state.rows[0][0], 'battle_id');
  assert.equal(ctx.sheets.battle_state.rows[1][0], '001');
  assert.equal(ctx.sheets.battle_history.rows.length, 3); // 見出し + 2 回分
  assert.deepEqual(ctx.lockCalls, { wait: 2, release: 2 });
});

test('GAS: 除外中の駒 (excluded) を含む状態を保存・読込しても除外状態が残る', () => {
  const C = require('../battle-core.js');
  const s = C.createDefaultState();
  const a = C.addPiece(s, { name: 'A', dex: 80 });
  C.addPiece(s, { name: 'B', dex: 50 });
  C.excludePiece(s, a.id);
  const ctx = createContext();
  assert.equal(post(ctx, { action: 'save', id: 'ex1', key: TEST_KEY, state: JSON.parse(JSON.stringify(s)) }).ok, true);
  const loaded = C.normalizeState(post(ctx, { action: 'load', id: 'ex1', key: TEST_KEY }).state);
  assert.equal(C.getPiece(loaded, a.id).excluded, true);
  assert.equal(C.currentActor(loaded).name, 'B');
});

test('GAS: SPREADSHEET_ID のスプレッドシートを openById で開く', () => {
  const ctx = createContext();
  post(ctx, { action: 'save', id: 'o1', key: TEST_KEY, state: sampleState });
  assert.ok(ctx.openByIdCalls.length > 0);
  assert.ok(ctx.openByIdCalls.every((id) => id === TEST_SPREADSHEET_ID));
});

test('GAS: 既存シート (よこふぉりあ側) には触れず、専用シートを末尾に作成する', () => {
  const existing = {
    'よこふぉりあ': [['日付', '内容'], ['2026-12-01', '既存データ']],
    '設定': [['key', 'value']]
  };
  const ctx = createContext(DEFAULT_PROPS, { existingSheets: existing });
  assert.equal(post(ctx, { action: 'save', id: 'y1', key: TEST_KEY, state: sampleState }).ok, true);

  assert.deepEqual(ctx.sheets['よこふぉりあ'].rows, existing['よこふぉりあ']);
  assert.deepEqual(ctx.sheets['設定'].rows, existing['設定']);
  assert.deepEqual(ctx.order, ['よこふぉりあ', '設定', 'battle_state', 'battle_history']);
  assert.deepEqual(ctx.insertCalls, [{ name: 'battle_state', index: 2 }, { name: 'battle_history', index: 3 }]);
});

test('GAS: 空の同名シートには見出しを書き、見出しが異なる同名シートには書き込まない', () => {
  const empty = createContext(DEFAULT_PROPS, { existingSheets: { battle_state: [] } });
  assert.equal(post(empty, { action: 'save', id: 'e1', key: TEST_KEY, state: sampleState }).ok, true);
  assert.equal(empty.sheets.battle_state.rows[0][0], 'battle_id');
  assert.equal(empty.sheets.battle_state.rows[1][0], 'e1');

  const foreignRows = [['名前', '点数'], ['A', 1]];
  const foreign = createContext(DEFAULT_PROPS, { existingSheets: { battle_state: foreignRows } });
  const res = post(foreign, { action: 'save', id: 'f1', key: TEST_KEY, state: sampleState });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'sheet_header_mismatch:battle_state');
  assert.match(res.message, /battle_state/);
  assert.deepEqual(foreign.sheets.battle_state.rows, foreignRows);
  assert.equal(foreign.sheets.battle_history, undefined);
  assert.deepEqual(foreign.lockCalls, { wait: 1, release: 1 });
});

test('GAS: setupSheets で専用シートと見出しを作成でき、再実行しても重複しない', () => {
  const ctx = createContext();
  ctx.context.setupSheets();
  ctx.context.setupSheets();
  assert.equal(ctx.sheets.battle_state.rows.length, 1);
  assert.equal(ctx.sheets.battle_history.rows.length, 1);
  assert.equal(ctx.sheets.battle_state.rows[0].length, 24);
  assert.equal(ctx.sheets.battle_history.rows[0][23], 'state_json_20');
});

test('GAS: 大きな状態は複数セルに分割して保存・復元する', () => {
  const ctx = createContext();
  const big = { ...sampleState, board: { ...sampleState.board, background: 'data:image/jpeg;base64,' + 'A'.repeat(120000) } };
  const r = post(ctx, { action: 'save', id: 'big', key: TEST_KEY, state: big });
  assert.equal(r.ok, true);
  const row = ctx.sheets.battle_state.rows[1];
  assert.equal(row[3], 3);
  assert.ok(row.slice(4).every((c) => typeof c === 'string' && c.length <= 45000));
  const loaded = post(ctx, { action: 'load', id: 'big', key: TEST_KEY });
  assert.deepEqual(loaded.state, big);
});

test('GAS: 上限を超える状態は拒否する', () => {
  const ctx = createContext();
  const huge = { ...sampleState, memo: 'x'.repeat(45000 * 20 + 1) };
  assert.deepEqual(post(ctx, { action: 'save', id: 'huge', key: TEST_KEY, state: huge }), { ok: false, error: 'state_too_large' });
});

test('GAS: 共有キーが一致しないリクエストを拒否する', () => {
  const ctx = createContext();
  assert.equal(post(ctx, { action: 'save', id: 's1', state: sampleState }).error, 'unauthorized');
  assert.equal(post(ctx, { action: 'save', id: 's1', key: 'wrong', state: sampleState }).error, 'unauthorized');
  assert.equal(post(ctx, { action: 'save', id: 's1', key: '', state: sampleState }).error, 'unauthorized');
  assert.equal(post(ctx, { action: 'save', id: 's1', key: TEST_KEY, state: sampleState }).ok, true);
  assert.equal(get(ctx, { action: 'load', id: 's1' }).error, 'unauthorized');
  assert.equal(get(ctx, { action: 'load', id: 's1', key: TEST_KEY }).ok, true);
  assert.equal(ctx.sheets.battle_history.rows.length, 2); // 拒否分は記録されない
});

test('GAS: BATTLE_KEY 未設定なら保存・読込を拒否し、分かりやすいエラーを返す', () => {
  for (const props of [{ SPREADSHEET_ID: TEST_SPREADSHEET_ID }, { SPREADSHEET_ID: TEST_SPREADSHEET_ID, BATTLE_KEY: '  ' }]) {
    const ctx = createContext(props);
    for (const res of [
      post(ctx, { action: 'save', id: 'k1', key: '', state: sampleState }),
      post(ctx, { action: 'load', id: 'k1', key: 'anything' }),
      get(ctx, { action: 'load', id: 'k1' })
    ]) {
      assert.equal(res.ok, false);
      assert.equal(res.error, 'missing_script_property:BATTLE_KEY');
      assert.match(res.message, /BATTLE_KEY/);
      assert.match(res.message, /スクリプト プロパティ/);
    }
    assert.deepEqual(ctx.openByIdCalls, []);
    assert.deepEqual(Object.keys(ctx.sheets), []);
  }
});

test('GAS: SPREADSHEET_ID 未設定なら保存・読込を拒否し、分かりやすいエラーを返す', () => {
  const ctx = createContext({ BATTLE_KEY: TEST_KEY });
  for (const res of [
    post(ctx, { action: 'save', id: 'n1', key: TEST_KEY, state: sampleState }),
    post(ctx, { action: 'load', id: 'n1', key: TEST_KEY })
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.error, 'missing_script_property:SPREADSHEET_ID');
    assert.match(res.message, /SPREADSHEET_ID/);
  }
  assert.deepEqual(ctx.openByIdCalls, []);
  assert.deepEqual(ctx.lockCalls, { wait: 1, release: 1 });
});

test('GAS: SPREADSHEET_ID のスプレッドシートを開けなければ spreadsheet_open_failed を返す', () => {
  const ctx = createContext(DEFAULT_PROPS, { openFails: true });
  const res = post(ctx, { action: 'save', id: 'x1', key: TEST_KEY, state: sampleState });
  assert.equal(res.error, 'spreadsheet_open_failed');
  assert.match(res.message, /SPREADSHEET_ID/);
  assert.deepEqual(ctx.lockCalls, { wait: 1, release: 1 });
});

test('GAS: baseRevision が一致しなければ競合として拒否する', () => {
  const ctx = createContext();
  post(ctx, { action: 'save', id: 'c1', key: TEST_KEY, state: sampleState });
  assert.equal(post(ctx, { action: 'save', id: 'c1', key: TEST_KEY, baseRevision: 0, state: sampleState }).error, 'conflict');
  assert.equal(post(ctx, { action: 'save', id: 'c1', key: TEST_KEY, baseRevision: 1, state: sampleState }).revision, 2);
});

test('GAS: 不正な入力はエラー応答を返す', () => {
  const ctx = createContext();
  assert.equal(post(ctx, { action: 'load', id: 'missing', key: TEST_KEY }).error, 'not_found');
  assert.equal(post(ctx, { action: 'save', id: '../x', key: TEST_KEY, state: sampleState }).error, 'invalid_battle_id');
  assert.equal(post(ctx, { action: 'save', id: 'ok', key: TEST_KEY, state: 'str' }).error, 'invalid_state');
  assert.equal(post(ctx, { action: 'drop', id: 'ok' }).error, 'unknown_action');
  assert.equal(JSON.parse(ctx.context.doPost({ postData: { contents: '{bad' } }).text).error, 'invalid_json');
  assert.equal(JSON.parse(ctx.context.doPost({}).text).error, 'empty_body');
});

test('GAS: ソースに実スプレッドシートID・キーや getActiveSpreadsheet を含まない', () => {
  assert.doesNotMatch(GAS_SOURCE, /getActiveSpreadsheet/);
  assert.doesNotMatch(GAS_SOURCE, /[A-Za-z0-9_-]{40,}/, 'スプレッドシートIDらしき長い文字列があります');
  assert.doesNotMatch(GAS_SOURCE, /docs\.google\.com\/spreadsheets\/d\//);
  assert.match(GAS_SOURCE, /getProperty\(name\)/);
});
