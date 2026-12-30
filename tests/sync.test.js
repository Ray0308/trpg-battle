'use strict';

// PL同期: 秘匿除外・部屋コード・リンク・ポーリング判定と、GASコードのモック実行。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const C = require('../battle-core.js');

function sampleWithSecrets() {
  const s = C.createSampleState();
  // 除外中の秘匿駒と、メモ付き公開駒を追加
  C.addPiece(s, { name: '除外の敵', faction: '敵', dex: 99, x: 0, y: 0, excluded: true, memo: '除外メモ' });
  s.pieces[0].memo = 'KPだけのメモ';
  return s;
}

test('PL同期データ: 秘匿駒の名前・位置・数値・メモ・ログを含まない', () => {
  const s = sampleWithSecrets();
  const payload = C.buildSyncPayload(s);
  const json = JSON.stringify(payload);
  assert.ok(!json.includes('待ち伏せ'), '隠蔽駒の名前');
  assert.ok(!json.includes('除外の敵'), '除外駒の名前');
  assert.ok(!json.includes('KPだけのメモ'), '公開駒のメモも送らない');
  assert.ok(!json.includes('隠蔽の例'), '秘匿駒のメモ');
  assert.deepEqual(payload.state.log, []);
  // 公開駒は位置・HP付きで残る
  const a = payload.state.pieces.find((p) => p.name === '探索者A');
  assert.ok(a && a.x === 1 && a.hp.cur === 12);
  // 秘匿駒は匿名プレースホルダ (行動順にいる分だけ)
  const ph = payload.state.pieces.filter((p) => p.name === '？？？');
  assert.equal(ph.length, 1);
  assert.equal(ph[0].hidden, true);
  assert.equal(ph[0].x, 0);
  // 壁・マスク・予告・フェーズは送る
  assert.ok(payload.state.walls.length > 0);
  assert.ok(payload.state.masks.length > 0);
  assert.equal(payload.state.phase.stage, 'move');
});

test('PL同期データ: 秘匿駒が行動中でもフェーズと順番が保たれ、名前は？？？', () => {
  const s = sampleWithSecrets();
  const secret = s.pieces.find((p) => p.name === '待ち伏せ');
  C.setActive(s, secret.id);
  C.resetPhase(s);
  s.phase.stage = 'action';
  s.phase.moveLeft = 1;
  const parsed = C.parseSyncPayload(C.buildSyncPayload(s));
  const cur = C.currentActor(parsed.state);
  assert.equal(cur.name, '？？？');
  assert.equal(C.plVisibleName(parsed.state, cur), '？？？');
  const info = C.phaseInfo(parsed.state);
  assert.equal(info.stage, 'action');
  assert.equal(info.moveLeft, 1);
  assert.equal(info.actorId, cur.id);
});

test('PL同期データ: 攻撃演出は公開駒同士だけ載り、秘匿が絡むと落ちる', () => {
  const s = sampleWithSecrets();
  const a = s.pieces.find((p) => p.name === '探索者A');
  const enemy = s.pieces.find((p) => p.name === '狂信者');
  const secret = s.pieces.find((p) => p.name === '待ち伏せ');
  const ok = C.buildSyncPayload(s, { attack: { fromId: a.id, toId: enemy.id, damage: 4 } });
  assert.deepEqual(ok.attack, { fromId: a.id, toId: enemy.id, damage: 4 });
  const ng = C.buildSyncPayload(s, { attack: { fromId: secret.id, toId: a.id, damage: 4 } });
  assert.equal(ng.attack, null);
  const ng2 = C.buildSyncPayload(s, { attack: { fromId: a.id, toId: secret.id, damage: 4 } });
  assert.equal(ng2.attack, null);
});

test('部屋コード・GAS URL・リンクの検証と往復', () => {
  assert.equal(C.isValidRoomCode('Ab3dEf7h'), true);
  assert.equal(C.isValidRoomCode('短い'), false);
  assert.equal(C.isValidRoomCode('has space!'), false);
  assert.equal(C.isValidRoomCode(''), false);
  const code = C.genRoomCode(() => 0.5);
  assert.equal(code.length, 8);
  assert.equal(C.isValidRoomCode(code), true);
  const gas = 'https://script.google.com/macros/s/ABC_def-123/exec';
  assert.equal(C.isValidGasUrl(gas), true);
  assert.equal(C.isValidGasUrl('https://example.com/exec'), false);
  assert.equal(C.isValidGasUrl('https://script.google.com/macros/s/ABC/dev'), false);
  const link = C.buildPlSyncLink('https://ray0308.github.io/trpg-battle/?v=old', {
    code: 'ひみつのことば', room: 'Ab3dEf7h', gas,
  });
  assert.ok(link.startsWith('https://ray0308.github.io/trpg-battle/?view=pl&lock='));
  assert.ok(!link.includes('ひみつのことば'), '解除コード自体は含めない');
  const parsed = C.parseSyncParams(link.slice(link.indexOf('?')));
  assert.deepEqual(parsed, { room: 'Ab3dEf7h', gas, roomInvalid: false });
  // 不正な部屋コードは同期しない。GAS URLは固定が既定
  assert.deepEqual(C.parseSyncParams('?room=!!&gas=https://example.com/'),
    { room: null, gas: C.DEFAULT_GAS_URL, roomInvalid: true });
  // 固定URLは妥当なGAS URLで、新リンクには gas= を含めない
  assert.equal(C.isValidGasUrl(C.DEFAULT_GAS_URL), true);
  const link2 = C.buildPlSyncLink('https://ray0308.github.io/trpg-battle/', {
    code: 'ひみつのことば', room: 'Ab3dEf7h',
  });
  assert.ok(!link2.includes('gas='), '固定GAS URLはリンクに含めない');
  assert.deepEqual(C.parseSyncParams(link2.slice(link2.indexOf('?'))),
    { room: 'Ab3dEf7h', gas: C.DEFAULT_GAS_URL, roomInvalid: false });
  const link3 = C.buildPlSyncLink('https://ray0308.github.io/trpg-battle/', {
    code: 'ひみつのことば', room: 'Ab3dEf7h', gas: C.DEFAULT_GAS_URL,
  });
  assert.ok(!link3.includes('gas='), '固定URLを明示してもリンクに含めない');
});

test('ポーリング判定: 新しいリビジョンだけ適用する', () => {
  assert.equal(C.shouldApplySync(0, 1), true);
  assert.equal(C.shouldApplySync(3, 4), true);
  assert.equal(C.shouldApplySync(3, 3), false);
  assert.equal(C.shouldApplySync(3, 2), false);
  assert.equal(C.shouldApplySync(0, 0), false);
  assert.equal(C.shouldApplySync(0, null), false);
  assert.equal(C.SYNC_POLL_MS, 3000);
});

test('受信ペイロード検証: 不正形式はnull、正常系は正規化される', () => {
  assert.equal(C.parseSyncPayload(null), null);
  assert.equal(C.parseSyncPayload({ format: 'other', state: {} }), null);
  assert.equal(C.parseSyncPayload({ format: C.SYNC_FORMAT }), null);
  const s = sampleWithSecrets();
  const parsed = C.parseSyncPayload(C.buildSyncPayload(s));
  assert.ok(parsed.state.pieces.length > 0);
  assert.equal(parsed.attack, null);
});

// ---- GAS (gas/battle-sync.gs) をモック環境で実行する ----
function loadGas() {
  const rows = [];
  const sheet = {
    appendRow(row) { rows.push(row.slice()); },
    getLastRow() { return rows.length; },
    getDataRange() {
      return { getValues: () => rows.map((r) => r.map((v) => (typeof v === 'string' && v.startsWith("'") ? v.slice(1) : v))) };
    },
    getRange(rowNumber) {
      return { setValues(vals) { rows[rowNumber - 1] = vals[0].slice(); } };
    },
  };
  const ss = {
    getSheetByName: (name) => (name === 'pl_sync' && rows.length ? sheet : null),
    insertSheet: () => sheet,
    getNumSheets: () => 1,
  };
  const sandbox = {
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: {
      MimeType: { JSON: 'json' },
      createTextOutput: (text) => ({ setMimeType() { return text; } }),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'gas', 'battle-sync.gs'), 'utf8'), sandbox);
  return sandbox;
}

test('GASモック: 保存→取得、リビジョン増加、部屋の分離、未保存部屋', () => {
  const gas = loadGas();
  const post = (obj) => JSON.parse(gas.doPost({ postData: { contents: JSON.stringify(obj) } }));
  const get = (params) => JSON.parse(gas.doGet({ parameter: params }));

  assert.deepEqual(get({ action: 'ping' }).ok, true);
  // 未保存の部屋は revision 0 / data null (PLは接続待ち表示)
  const empty = get({ action: 'load', room: 'Room1234' });
  assert.equal(empty.ok, true);
  assert.equal(empty.revision, 0);
  assert.equal(empty.data, null);

  const payload = C.buildSyncPayload(sampleWithSecrets());
  const saved = post({ action: 'save', room: 'Room1234', data: payload });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);
  const loaded = get({ action: 'load', room: 'Room1234' });
  assert.equal(loaded.revision, 1);
  assert.deepEqual(loaded.data, payload);
  assert.ok(!JSON.stringify(loaded.data).includes('待ち伏せ'));

  const saved2 = post({ action: 'save', room: 'Room1234', data: payload });
  assert.equal(saved2.revision, 2);
  // 別部屋は混ざらない
  assert.equal(get({ action: 'load', room: 'Other999' }).revision, 0);
  // 不正な部屋コードは拒否
  assert.equal(post({ action: 'save', room: '!!', data: payload }).ok, false);
  assert.equal(get({ action: 'load', room: 'x' }).ok, false);
});

test('PL同期データ: PC以外のHP/MP/SAN/DEXは送信時点で伏せ、秘匿プレースホルダにMOVを含めない', () => {
  const s = sampleWithSecrets();
  const payload = C.buildSyncPayload(s);
  for (const p of payload.state.pieces) {
    if (p.faction === 'PC') continue;
    assert.equal(p.dex, 0, p.name + ' DEX');
    assert.ok(p.hp.cur <= 1 && p.hp.max <= 1, p.name + ' HP');
    assert.deepEqual(p.mp, { cur: 0, max: 0 }, p.name + ' MP');
    assert.deepEqual(p.san, { cur: 0, max: 0 }, p.name + ' SAN');
  }
  const pc = payload.state.pieces.find((p) => p.name === '探索者A');
  assert.equal(pc.dex, 70);
  assert.deepEqual(pc.hp, { cur: 12, max: 12 });
  const secret = payload.state.pieces.find((p) => p.name === '？？？');
  assert.ok(secret);
  assert.equal(secret.mov, null, '秘匿駒のMOVを漏らさない');
  // HP0の敵は倒れていることだけ分かる
  const s2 = C.createSampleState();
  const enemy = s2.pieces.find((p) => p.name === '狂信者');
  enemy.hp.cur = 0;
  const down = C.buildSyncPayload(s2).state.pieces.find((p) => p.name === '狂信者');
  assert.deepEqual(down.hp, { cur: 0, max: 1 });
});

test('PL同期データ: 背景の埋め込み画像は含めず、URL背景は残す。サイズ上限判定がある', () => {
  const s = C.createSampleState();
  s.board.background = 'data:image/jpeg;base64,' + 'A'.repeat(5000);
  assert.equal(C.buildSyncPayload(s).state.board.background, '');
  s.board.background = 'https://example.com/map.jpg';
  assert.equal(C.buildSyncPayload(s).state.board.background, 'https://example.com/map.jpg');
  assert.ok(C.SYNC_MAX_PAYLOAD_CHARS <= 900000);
  const big = { state: { pieces: [{ image: 'x'.repeat(C.SYNC_MAX_PAYLOAD_CHARS + 10) }] } };
  assert.ok(C.syncPayloadChars(big) > C.SYNC_MAX_PAYLOAD_CHARS);
});

test('再送間隔はバックオフし、巻き戻りリビジョンにも更新時刻で追従する', () => {
  assert.equal(C.syncRetryDelayMs(1), 2000);
  assert.equal(C.syncRetryDelayMs(2), 4000);
  assert.equal(C.syncRetryDelayMs(3), 8000);
  assert.equal(C.syncRetryDelayMs(99), 30000);
  assert.equal(C.SYNC_FETCH_TIMEOUT_MS, 10000);
  // GAS作り直しでリビジョンが巻き戻っても、更新時刻が新しければ適用
  assert.equal(C.shouldApplySync(10, 1, '2026-12-30T01:00:00.000Z', '2026-12-30T02:00:00.000Z'), true);
  assert.equal(C.shouldApplySync(10, 1, '2026-12-30T02:00:00.000Z', '2026-12-30T01:00:00.000Z'), false);
  assert.equal(C.shouldApplySync(10, 10, '2026-12-30T01:00:00.000Z', '2026-12-30T01:00:00.000Z'), false);
});

test('壊れた部屋コードのリンクを検知し、部屋コード無しリンクは不正扱いしない', () => {
  assert.equal(C.parseSyncParams('?view=pl&lock=abc&room=').roomInvalid, true);
  assert.equal(C.parseSyncParams('?view=pl&room=ab').roomInvalid, true);
  assert.equal(C.parseSyncParams('?view=pl&lock=abc').roomInvalid, false);
  assert.equal(C.parseSyncParams('').roomInvalid, false);
});

test('JSON読み込み上限: サイズと駒数', () => {
  assert.equal(C.importLimitError(1000, 10), null);
  assert.ok(C.importLimitError(C.IMPORT_MAX_BYTES + 1, 10).includes('大きすぎます'));
  assert.ok(C.importLimitError(1000, C.IMPORT_MAX_PIECES + 1).includes('駒が多すぎます'));
});

test('セッション終了ペイロード: 盤面を含まず、PL側で終了として解釈される', () => {
  const end = C.buildSyncEndPayload({ sentAt: 12345 });
  assert.equal(end.format, C.SYNC_FORMAT);
  assert.equal(end.session, 'ended');
  assert.equal(end.state, null);
  assert.equal(end.attack, null);
  assert.equal(end.sentAt, 12345);
  // 盤面・秘匿が一切残らない
  assert.ok(!JSON.stringify(end).includes('探索者'));
  assert.equal(C.isSyncEndPayload(end), true);
  assert.deepEqual(C.parseSyncPayload(end), { ended: true, state: null, attack: null, sentAt: 12345 });
  // 通常ペイロードは live で、終了ではない (旧ペイロード互換: session無しも live)
  const live = C.buildSyncPayload(sampleWithSecrets());
  assert.equal(live.session, 'live');
  assert.equal(C.isSyncEndPayload(live), false);
  assert.equal(C.parseSyncPayload(live).ended, false);
  const legacy = C.buildSyncPayload(sampleWithSecrets());
  delete legacy.session;
  assert.equal(C.parseSyncPayload(legacy).ended, false);
  assert.equal(C.isSyncEndPayload(null), false);
  assert.equal(C.isSyncEndPayload({ format: 'other', session: 'ended' }), false);
});

test('GASモック: 終了で部屋の盤面が消え、同じ部屋で再開できる', () => {
  const gas = loadGas();
  const post = (obj) => JSON.parse(gas.doPost({ postData: { contents: JSON.stringify(obj) } }));
  const get = (params) => JSON.parse(gas.doGet({ parameter: params }));
  const payload = C.buildSyncPayload(sampleWithSecrets());
  assert.equal(post({ action: 'save', room: 'Room1234', data: payload }).revision, 1);
  // 終了: 盤面は終了フラグで上書きされる
  assert.equal(post({ action: 'save', room: 'Room1234', data: C.buildSyncEndPayload() }).revision, 2);
  const ended = get({ action: 'load', room: 'Room1234' });
  assert.equal(C.isSyncEndPayload(ended.data), true);
  assert.ok(!JSON.stringify(ended.data).includes('探索者A'), '終了後は盤面が残らない');
  // 再開: 同じ部屋に通常ペイロードを送ればリビジョンが進んで復帰する
  assert.equal(post({ action: 'save', room: 'Room1234', data: payload }).revision, 3);
  const resumed = get({ action: 'load', room: 'Room1234' });
  assert.equal(C.parseSyncPayload(resumed.data).ended, false);
  assert.equal(C.shouldApplySync(ended.revision, resumed.revision, ended.updatedAt, resumed.updatedAt), true);
});

test('PL自動停止: 更新なしで間隔が伸び、30分で停止する', () => {
  const min = 60 * 1000;
  assert.equal(C.syncPollDelayMs(0), 3000);
  assert.equal(C.syncPollDelayMs(4 * min), 3000);
  assert.equal(C.syncPollDelayMs(5 * min), 15000);
  assert.equal(C.syncPollDelayMs(14 * min), 15000);
  assert.equal(C.syncPollDelayMs(15 * min), 60000);
  assert.equal(C.syncPollDelayMs(29 * min), 60000);
  assert.equal(C.syncPollDelayMs(30 * min), null, '30分更新なしで自動停止');
  assert.equal(C.syncPollDelayMs(24 * 60 * min), null);
  assert.equal(C.SYNC_IDLE_STOP_MS, 30 * min);
  assert.equal(C.syncPollDelayMs(undefined), 3000);
});
