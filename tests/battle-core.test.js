'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../battle-core.js');

function seq(values) {
  let i = 0;
  return () => values[i++ % values.length];
}

function stateWith(pieces) {
  const s = C.createDefaultState();
  pieces.forEach((p) => C.addPiece(s, p));
  return s;
}

function names(s) {
  return s.order.map((id) => C.getPiece(s, id).name);
}

test('parseDice: 基本形式と全角入力を解釈する', () => {
  assert.deepEqual(C.parseDice('1D100'), [{ sign: 1, count: 1, sides: 100 }]);
  assert.deepEqual(C.parseDice('2d6'), [{ sign: 1, count: 2, sides: 6 }]);
  assert.deepEqual(C.parseDice('D6'), [{ sign: 1, count: 1, sides: 6 }]);
  assert.deepEqual(C.parseDice(' 1D6 + 2 '), [{ sign: 1, count: 1, sides: 6 }, { sign: 1, value: 2 }]);
  assert.deepEqual(C.parseDice('１Ｄ６＋１Ｄ４－１'), [
    { sign: 1, count: 1, sides: 6 },
    { sign: 1, count: 1, sides: 4 },
    { sign: -1, value: 1 }
  ]);
});

test('parseDice: 不正な式はエラー', () => {
  for (const bad of ['', 'abc', '1D', '1D6+', '1D6++2', '5', '0D6', '1D0', '101D6', '1D1001', '1D6*2']) {
    assert.throws(() => C.parseDice(bad), Error, bad);
  }
});

test('rollDice: 乱数を差し替えて合計と詳細を確認', () => {
  const r = C.rollDice('2D6+2', seq([0, 0.999]));
  assert.equal(r.total, 1 + 6 + 2);
  assert.deepEqual(r.rolls, [[1, 6]]);
  assert.equal(r.expr, '2D6+2');
  assert.equal(r.detail, '2D6+2 → [1,6]+2 = 9');

  const d100 = C.rollDice('1D100', () => 0.4199);
  assert.equal(d100.total, 42);

  const minus = C.rollDice('1D6-1D4', seq([0.5, 0.99]));
  assert.equal(minus.total, 4 - 4);
});

test('rollDice: 既定の乱数でも範囲内に収まる', () => {
  for (let i = 0; i < 500; i++) {
    const r = C.rollDice('1D100');
    assert.ok(r.total >= 1 && r.total <= 100);
  }
});

test('addPiece: DEX 降順の位置へ挿入し、空きマスに配置する', () => {
  const s = stateWith([
    { name: 'A', dex: 50 },
    { name: 'B', dex: 70 },
    { name: 'C', dex: 60 },
    { name: 'D', dex: 60 }
  ]);
  assert.deepEqual(names(s), ['B', 'C', 'D', 'A']);
  const cells = s.pieces.map((p) => C.cellKey(p.x, p.y));
  assert.equal(new Set(cells).size, 4);
});

test('addPiece: 戦闘開始前は DEX 最上位が行動中になる', () => {
  const s = stateWith([{ name: 'A', dex: 50 }, { name: 'B', dex: 90 }]);
  assert.equal(C.isBattleStarted(s), false);
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.nextActor(s).name, 'A');
});

test('addPiece: 戦闘中は行動中の駒より前に入っても行動中は維持される', () => {
  const s = stateWith([{ name: 'A', dex: 50 }, { name: 'B', dex: 40 }]);
  C.nextTurn(s); // B が行動中
  assert.equal(C.currentActor(s).name, 'B');
  C.addPiece(s, { name: 'Z', dex: 90 });
  assert.equal(C.currentActor(s).name, 'B');
});

test('sortOrderByDex: 同値は既存順を維持し、行動中を保持する', () => {
  const s = stateWith([{ name: 'A', dex: 50 }, { name: 'B', dex: 50 }, { name: 'C', dex: 10 }]);
  const cId = s.order[2];
  C.moveOrder(s, cId, -1);
  C.moveOrder(s, cId, -1); // C を先頭へ
  assert.deepEqual(names(s), ['C', 'A', 'B']);
  C.sortOrderByDex(s);
  assert.deepEqual(names(s), ['A', 'B', 'C']);
  assert.equal(C.currentActor(s).name, 'A'); // 開始前は先頭

  C.moveOrder(s, cId, -1);
  C.moveOrder(s, cId, -1); // C, A, B
  C.nextTurn(s);
  C.nextTurn(s); // C・A が行動済み、B が行動中
  C.sortOrderByDex(s);
  assert.deepEqual(names(s), ['A', 'B', 'C']);
  assert.equal(C.currentActor(s).name, 'B');
});

test('nextTurn: 行動済みにして進み、末尾でラウンドを更新する', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 50 }]);
  assert.equal(C.currentActor(s).name, 'A');
  assert.equal(C.nextActor(s).name, 'B');

  let info = C.nextTurn(s);
  assert.equal(info.newRound, false);
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.getPiece(s, info.fromId).acted, true);

  info = C.nextTurn(s);
  assert.equal(info.newRound, true);
  assert.equal(info.round, 2);
  assert.equal(s.round, 2);
  assert.equal(C.currentActor(s).name, 'A');
  assert.ok(s.pieces.every((p) => !p.acted));
});

test('nextTurn: 駒が無ければ null', () => {
  const s = C.createDefaultState();
  assert.equal(C.nextTurn(s), null);
  assert.equal(C.currentActor(s), null);
  assert.equal(C.nextActor(s), null);
});

test('startNewRound: ラウンド加算・先頭へ戻し・行動済み解除', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 50 }]);
  C.nextTurn(s);
  const r = C.startNewRound(s);
  assert.equal(r, 2);
  assert.equal(s.currentIndex, 0);
  assert.ok(s.pieces.every((p) => !p.acted));
});

test('moveOrder: 上下入れ替えと端での拒否、行動中の追従', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 50 }, { name: 'C', dex: 30 }]);
  const a = s.order[0];
  assert.equal(C.moveOrder(s, a, -1), false);
  assert.equal(C.moveOrder(s, a, 1), true);
  assert.deepEqual(names(s), ['B', 'A', 'C']);
  assert.equal(C.currentActor(s).name, 'B'); // 開始前は先頭が行動中
  assert.equal(C.moveOrder(s, s.order[2], 1), false);

  C.nextTurn(s); // B 行動済み → A が行動中
  assert.equal(C.moveOrder(s, a, -1), true);
  assert.deepEqual(names(s), ['A', 'B', 'C']);
  assert.equal(C.currentActor(s).name, 'A'); // 戦闘中は行動中の駒に追従
});

test('removePiece: 行動順と行動中インデックスを調整する', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 50 }, { name: 'C', dex: 30 }]);
  C.nextTurn(s);
  C.nextTurn(s); // C が行動中
  C.removePiece(s, s.order[0]); // A を削除
  assert.deepEqual(names(s), ['B', 'C']);
  assert.equal(C.currentActor(s).name, 'C');
  C.removePiece(s, s.order[1]); // 行動中の C を削除 → 先頭へ
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.removePiece(s, 'nope'), null);
});

function idOf(s, name) {
  return s.pieces.find((p) => p.name === name).id;
}

test('removePiece: 戦闘中に行動中の駒を消すと次の駒が行動中になり、ラウンドは進まない', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 50 }, { name: 'C', dex: 30 }]);
  C.nextTurn(s); // A 行動済み、B 行動中
  C.removePiece(s, idOf(s, 'B'));
  assert.deepEqual(names(s), ['A', 'C']);
  assert.equal(C.currentActor(s).name, 'C');
  assert.equal(s.round, 1);
  assert.equal(C.getPiece(s, idOf(s, 'A')).acted, true);
});

test('removePiece: 末尾の行動中の駒を消すとラウンドが進み、行動済みが解除される', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 50 }]);
  C.nextTurn(s); // B 行動中
  C.removePiece(s, idOf(s, 'B'));
  assert.equal(s.round, 2);
  assert.equal(C.currentActor(s).name, 'A');
  assert.ok(s.pieces.every((p) => !p.acted));
});

test('removePiece: 開始前は先頭が行動中のまま、最後の1体を消すと行動中なし', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 50 }]);
  C.removePiece(s, idOf(s, 'A'));
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(s.round, 1);
  C.removePiece(s, idOf(s, 'B'));
  assert.deepEqual(s.order, []);
  assert.equal(C.currentActor(s), null);
  assert.equal(C.nextTurn(s), null);
});

test('removePiece: 行動中より前の駒・除外中の駒を消しても行動中は変わらない', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }, { name: 'C', dex: 40 }, { name: 'D', dex: 20 }]);
  C.nextTurn(s);
  C.nextTurn(s); // C 行動中
  C.excludePiece(s, idOf(s, 'D'));
  C.removePiece(s, idOf(s, 'A'));
  assert.equal(C.currentActor(s).name, 'C');
  C.removePiece(s, idOf(s, 'D'));
  assert.equal(C.currentActor(s).name, 'C');
  assert.deepEqual(names(s), ['B', 'C']);
});

test('excludePiece / includePiece: 行動順の位置は残したまま順送りで飛ばし、復帰で元の位置に戻る', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }, { name: 'C', dex: 40 }]);
  const b = idOf(s, 'B');
  const r = C.excludePiece(s, b);
  assert.equal(r.piece.excluded, true);
  assert.equal(C.excludePiece(s, b), null, '二重除外は不可');
  assert.deepEqual(names(s), ['A', 'B', 'C']);
  assert.equal(C.countInTurn(s), 2);
  assert.equal(C.isInTurn(s, b), false);
  assert.equal(C.nextActor(s).name, 'C');

  let info = C.nextTurn(s); // A → C (B を飛ばす)
  assert.equal(C.getPiece(s, info.toId).name, 'C');
  assert.equal(C.getPiece(s, b).acted, false);
  info = C.nextTurn(s); // C → 新ラウンドで A
  assert.equal(info.newRound, true);
  assert.equal(C.currentActor(s).name, 'A');

  assert.equal(C.includePiece(s, b).name, 'B');
  assert.equal(C.includePiece(s, b), null, '除外中でなければ復帰不可');
  assert.equal(C.currentActor(s).name, 'A');
  assert.equal(C.nextActor(s).name, 'B');
  C.nextTurn(s);
  assert.equal(C.currentActor(s).name, 'B');
});

test('excludePiece: 行動中の駒を除外すると次へ送り、末尾ならラウンドを進める', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }, { name: 'C', dex: 40 }]);
  C.nextTurn(s); // B 行動中
  let r = C.excludePiece(s, idOf(s, 'B'));
  assert.equal(r.newRound, false);
  assert.equal(C.currentActor(s).name, 'C');
  r = C.excludePiece(s, idOf(s, 'C'));
  assert.equal(r.newRound, true);
  assert.equal(r.round, 2);
  assert.equal(C.currentActor(s).name, 'A');
  assert.equal(C.nextActor(s).name, 'A', '残り1体なら次も同じ駒');
});

test('excludePiece: 開始前に先頭を除外すると次の駒が先頭として行動中、追加・並べ替え・ラウンド更新も除外を飛ばす', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }]);
  C.excludePiece(s, idOf(s, 'A'));
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.isBattleStarted(s), false);
  C.addPiece(s, { name: 'Z', dex: 10 });
  assert.equal(C.currentActor(s).name, 'B');
  C.sortOrderByDex(s);
  assert.equal(C.currentActor(s).name, 'B');
  C.startNewRound(s);
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.setActive(s, idOf(s, 'A')), false, '除外中の駒は行動中にできない');
  assert.equal(C.setActive(s, idOf(s, 'Z')), true);
});

test('excludePiece: 全員除外すると行動中なし・順送り不可、復帰した駒が行動中になる', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }]);
  C.nextTurn(s); // 戦闘中、B 行動中
  C.excludePiece(s, idOf(s, 'A'));
  C.excludePiece(s, idOf(s, 'B'));
  assert.equal(C.countInTurn(s), 0);
  assert.equal(C.currentActor(s), null);
  assert.equal(C.nextActor(s), null);
  assert.equal(C.nextTurn(s), null);
  C.includePiece(s, idOf(s, 'B'));
  assert.equal(C.currentActor(s).name, 'B');
});

// ---------- 回帰: 第1ラウンド・全員未行動で KP が行動中を手動指定した場合 ----------

function pinnedB() {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }, { name: 'C', dex: 40 }, { name: 'D', dex: 20 }]);
  assert.equal(C.setActive(s, idOf(s, 'B')), true);
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(s.round, 1);
  assert.ok(s.pieces.every((p) => !p.acted));
  assert.equal(C.isBattleStarted(s), false);
  assert.equal(s.activePinned, true);
  return s;
}

test('回帰(手動指定): 無関係な駒を削除しても行動中は変わらない', () => {
  const s = pinnedB();
  C.removePiece(s, idOf(s, 'C'));
  assert.equal(C.currentActor(s).name, 'B');
  C.removePiece(s, idOf(s, 'A')); // 行動中より前の駒
  assert.equal(C.currentActor(s).name, 'B');
  assert.deepEqual(names(s), ['B', 'D']);
  assert.equal(s.round, 1);
});

test('回帰(手動指定): 無関係な駒を除外・復帰しても行動中は変わらない', () => {
  const s = pinnedB();
  C.excludePiece(s, idOf(s, 'C'));
  assert.equal(C.currentActor(s).name, 'B');
  C.excludePiece(s, idOf(s, 'A'));
  assert.equal(C.currentActor(s).name, 'B');
  C.includePiece(s, idOf(s, 'A'));
  assert.equal(C.currentActor(s).name, 'B');
  C.includePiece(s, idOf(s, 'C'));
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.nextActor(s).name, 'C');
});

test('回帰(手動指定): DEX順の再整列・上下入れ替え・駒追加でも行動中は変わらない', () => {
  const s = pinnedB();
  C.moveOrder(s, idOf(s, 'D'), -1);
  C.moveOrder(s, idOf(s, 'D'), -1);
  C.moveOrder(s, idOf(s, 'D'), -1); // D, A, B, C
  assert.deepEqual(names(s), ['D', 'A', 'B', 'C']);
  assert.equal(C.currentActor(s).name, 'B');
  C.sortOrderByDex(s);
  assert.deepEqual(names(s), ['A', 'B', 'C', 'D']);
  assert.equal(C.currentActor(s).name, 'B');
  C.addPiece(s, { name: 'Z', dex: 99 }); // 先頭に入る
  assert.deepEqual(names(s), ['Z', 'A', 'B', 'C', 'D']);
  assert.equal(C.currentActor(s).name, 'B');
});

test('回帰(手動指定): 並びが変わらない再整列は状態を一切変えない', () => {
  const s = pinnedB();
  const before = JSON.stringify(s);
  C.sortOrderByDex(s);
  assert.equal(JSON.stringify(s), before);
  // 旧データ相当 (指定フラグなし) でも同じ
  const legacy = JSON.parse(before);
  delete legacy.activePinned;
  const loaded = C.normalizeState(legacy);
  const loadedBefore = JSON.stringify(loaded);
  C.sortOrderByDex(loaded);
  assert.equal(JSON.stringify(loaded), loadedBefore);
  assert.equal(C.currentActor(loaded).name, 'B');
});

test('回帰(手動指定): 行動中の駒自身を削除・除外すると次の駒へ送り、ラウンドは進まない', () => {
  let s = pinnedB();
  C.removePiece(s, idOf(s, 'B'));
  assert.equal(C.currentActor(s).name, 'C');
  assert.equal(s.round, 1);
  C.removePiece(s, idOf(s, 'A')); // 送られた C も以後維持される
  assert.equal(C.currentActor(s).name, 'C');

  s = pinnedB();
  const r = C.excludePiece(s, idOf(s, 'B'));
  assert.equal(r.newRound, false);
  assert.equal(C.currentActor(s).name, 'C');
  assert.equal(s.round, 1);
  C.includePiece(s, idOf(s, 'B'));
  assert.equal(C.currentActor(s).name, 'C');

  // 末尾の駒を指定して削除すると先頭へ戻る (未行動のままラウンドは進めない)
  s = pinnedB();
  C.setActive(s, idOf(s, 'D'));
  C.removePiece(s, idOf(s, 'D'));
  assert.equal(C.currentActor(s).name, 'A');
  assert.equal(s.round, 1);
  assert.ok(s.pieces.every((p) => !p.acted));
});

test('回帰(手動指定): 最後の1体まで消すと指定は解除され、追加した駒は通常どおり先頭追従', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }]);
  C.setActive(s, idOf(s, 'B'));
  C.removePiece(s, idOf(s, 'A'));
  C.removePiece(s, idOf(s, 'B'));
  assert.equal(s.activePinned, false);
  C.addPiece(s, { name: 'X', dex: 10 });
  C.addPiece(s, { name: 'Y', dex: 90 });
  assert.equal(C.currentActor(s).name, 'Y');
});

test('回帰(手動指定): 順送り・ラウンド更新で指定は解除され、以後は通常の順送り', () => {
  const s = pinnedB();
  C.nextTurn(s); // B 行動済み → C
  assert.equal(C.currentActor(s).name, 'C');
  C.nextTurn(s);
  const info = C.nextTurn(s); // D の次 → ラウンド2
  assert.equal(info.newRound, true);
  assert.equal(s.activePinned, false);
  assert.equal(C.currentActor(s).name, 'A');

  const s2 = pinnedB();
  C.startNewRound(s2);
  assert.equal(s2.activePinned, false);
  assert.equal(C.currentActor(s2).name, 'A');
});

test('回帰(手動指定): 指定は保存・読込で保持され、旧データでも先頭以外の行動中を手動指定として扱う', () => {
  const s = pinnedB();
  const json = JSON.parse(JSON.stringify(s));
  const loaded = C.normalizeState(json);
  assert.deepEqual(loaded, json);
  C.removePiece(loaded, idOf(loaded, 'C'));
  assert.equal(C.currentActor(loaded).name, 'B');

  const legacy = JSON.parse(JSON.stringify(s));
  delete legacy.activePinned;
  const fromLegacy = C.normalizeState(legacy);
  assert.equal(fromLegacy.activePinned, true);
  C.excludePiece(fromLegacy, idOf(fromLegacy, 'A'));
  assert.equal(C.currentActor(fromLegacy).name, 'B');

  const plain = JSON.parse(JSON.stringify(stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }])));
  delete plain.activePinned;
  assert.equal(C.normalizeState(plain).activePinned, false);
  plain.activePinned = 'yes';
  assert.equal(C.normalizeState(plain).activePinned, false, '真偽値以外は指定なし');
});

test('normalizeState: excluded の無い旧データは除外なしとして読める (後方互換)', () => {
  const old = {
    version: 1,
    board: { cols: 12, rows: 10, cellSize: 56, background: '' },
    pieces: [
      { id: 'a', name: 'A', faction: 'PC', dex: 80, hp: { cur: 10, max: 10 }, x: 0, y: 0, hidden: false, casting: false, acted: true },
      { id: 'b', name: 'B', faction: '敵', dex: 50, hp: { cur: 5, max: 5 }, x: 1, y: 0, hidden: false, casting: false, acted: false }
    ],
    order: ['a', 'b'],
    currentIndex: 1,
    round: 3
  };
  const s = C.normalizeState({ format: 'trpg-battle', version: 1, state: old });
  assert.ok(s.pieces.every((p) => p.excluded === false));
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(s.round, 3);
  assert.equal(C.nextTurn(s).newRound, true);
});

test('normalizeState: excluded を保存・読込で保持し、行動中が除外中なら次の駒に補正する', () => {
  const s = stateWith([{ name: 'A', dex: 80 }, { name: 'B', dex: 60 }, { name: 'C', dex: 40 }]);
  C.nextTurn(s); // B 行動中
  C.excludePiece(s, idOf(s, 'A'));
  const json = JSON.parse(JSON.stringify(s));
  assert.deepEqual(C.normalizeState(json), json);

  json.currentIndex = 0; // 手編集等で行動中が除外中の駒を指している
  const fixed = C.normalizeState(json);
  assert.equal(C.currentActor(fixed).name, 'B');
  json.pieces.forEach((p) => { p.excluded = 'yes'; }); // 真偽値以外は除外扱いしない
  assert.ok(C.normalizeState(json).pieces.every((p) => p.excluded === false));
});

test('movePiece: 盤面内に吸着し、同位置は変更なし', () => {
  const s = stateWith([{ name: 'A', x: 1, y: 1 }]);
  const id = s.pieces[0].id;
  assert.equal(C.movePiece(s, id, 1, 1), null);
  const r = C.movePiece(s, id, 99, -5);
  assert.deepEqual(r, { from: { x: 1, y: 1 }, to: { x: s.board.cols - 1, y: 0 } });
});

test('resizeBoard: 駒を盤面内に収め、範囲外のマスク・予告を除去する', () => {
  const s = stateWith([{ name: 'A', x: 11, y: 9 }]);
  C.setCellFlag(s.masks, 11, 9, true);
  C.setCellFlag(s.masks, 2, 2, true);
  C.setCellFlag(s.warnings, 10, 0, true);
  C.resizeBoard(s, 6, 5, 40);
  assert.deepEqual([s.board.cols, s.board.rows, s.board.cellSize], [6, 5, 40]);
  assert.deepEqual([s.pieces[0].x, s.pieces[0].y], [5, 4]);
  assert.deepEqual(s.masks, ['2,2']);
  assert.deepEqual(s.warnings, []);
  C.resizeBoard(s, 1, 999, 1);
  assert.deepEqual([s.board.cols, s.board.rows, s.board.cellSize], [C.LIMITS.minCols, C.LIMITS.maxRows, C.LIMITS.minCell]);
});

test('setCellFlag / hasCell: 重複なく塗る・消す', () => {
  const list = [];
  assert.equal(C.setCellFlag(list, 1, 2, true), true);
  assert.equal(C.setCellFlag(list, 1, 2, true), false);
  assert.equal(C.hasCell(list, 1, 2), true);
  assert.equal(C.setCellFlag(list, 1, 2, false), true);
  assert.equal(C.setCellFlag(list, 1, 2, false), false);
  assert.deepEqual(list, []);
});

test('cellsInRange: 距離の数え方ごとのマス数と盤面端の切り取り', () => {
  assert.equal(C.cellsInRange(5, 5, 2, 20, 20, 'chebyshev').length, 25);
  assert.equal(C.cellsInRange(5, 5, 2, 20, 20, 'manhattan').length, 13);
  assert.equal(C.cellsInRange(5, 5, 2, 20, 20, 'euclid').length, 21);
  assert.equal(C.cellsInRange(5, 5, 0, 20, 20, 'chebyshev').length, 1);
  assert.equal(C.cellsInRange(0, 0, 1, 20, 20, 'chebyshev').length, 4);
});

test('normalizeState: 不正値を補正し、欠けた行動順を補う', () => {
  const s = C.normalizeState({
    board: { cols: 500, rows: 'x', cellSize: 10, background: 'javascript:alert(1)' },
    pieces: [
      { id: 'a', name: 'A', dex: 30, x: 999, y: -1, faction: '謎', image: 'javascript:alert(1)' },
      { id: 'a', name: 'A2', dex: 90 },
      { id: 'b', name: '', dex: 60, hp: { cur: 3, max: 12 } },
      null
    ],
    order: ['b', 'b', 'zzz'],
    currentIndex: 99,
    round: 0,
    masks: ['1,1', '1,1', 'bad', '999,1'],
    warnings: ['0,0'],
    range: { show: true, radius: 999, metric: 'hex' },
    log: [{ t: 1, type: 'dice', text: 'x' }, { text: 5 }, 'str']
  });
  assert.equal(s.board.cols, C.LIMITS.maxCols);
  assert.equal(s.board.rows, 10);
  assert.equal(s.board.cellSize, C.LIMITS.minCell);
  assert.equal(s.board.background, '');
  assert.equal(s.pieces.length, 3);
  assert.notEqual(s.pieces[0].id, s.pieces[1].id);
  assert.equal(s.pieces[0].faction, 'その他');
  assert.equal(s.pieces[0].image, '');
  assert.deepEqual([s.pieces[0].x, s.pieces[0].y], [C.LIMITS.maxCols - 1, 0]);
  assert.equal(s.pieces[2].name, '名無し');
  assert.deepEqual(s.pieces[2].hp, { cur: 3, max: 12 });
  assert.equal(s.order[0], 'b');
  assert.deepEqual(s.order.slice(1).map((id) => C.getPiece(s, id).name), ['A2', 'A']);
  assert.equal(s.currentIndex, 2);
  assert.equal(s.round, 1);
  assert.deepEqual(s.masks, ['1,1']);
  assert.deepEqual(s.range, { show: true, radius: C.LIMITS.maxRadius, metric: 'chebyshev' });
  assert.equal(s.log.length, 1);
});

test('normalizeState: エクスポート形式 (format ラッパー) を受け付け、往復で同一になる', () => {
  const s = stateWith([{ name: '探索者', dex: 70, image: 'assets/a.png', memo: 'メモ' }]);
  C.setCellFlag(s.masks, 2, 3, true);
  C.resetPhase(s);
  C.addLog(s, 'dice', 'ダイス: 1D100 → [42] = 42', 1000);
  const wrapped = JSON.parse(JSON.stringify({ format: 'trpg-battle', version: 1, state: s }));
  assert.deepEqual(C.normalizeState(wrapped), JSON.parse(JSON.stringify(s)));
});

test('normalizeState: オブジェクト以外はエラー', () => {
  for (const bad of [null, 1, 'x', []]) {
    assert.throws(() => C.normalizeState(bad), /形式/);
  }
});

test('isSafeImageSrc: 危険なスキームを拒否する', () => {
  for (const ok of ['', 'https://example.com/a.png', 'http://x/y.jpg', 'assets/koma.png', './a.webp', 'data:image/png;base64,AAAA']) {
    assert.equal(C.isSafeImageSrc(ok), true, ok);
  }
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html;base64,AAAA', 'vbscript:x', 'file:///C:/a.png']) {
    assert.equal(C.isSafeImageSrc(bad), false, bad);
  }
});

test('initials / cellLabel', () => {
  assert.equal(C.initials('Harvey Walters'), 'HW');
  assert.equal(C.initials('alice'), 'AL');
  assert.equal(C.initials('深きもの'), '深き');
  assert.equal(C.initials('  '), '?');
  assert.equal(C.cellLabel(0, 0), 'A1');
  assert.equal(C.cellLabel(25, 9), 'Z10');
  assert.equal(C.cellLabel(26, 0), 'AA1');
});

test('pieceLabel: 駒ラベルは頭3文字まで', () => {
  assert.equal(C.pieceLabel('深きものども'), '深きも');
  assert.equal(C.pieceLabel('浦井 京介'), '浦井 ');
  assert.equal(C.pieceLabel('alice'), 'ali');
  assert.equal(C.pieceLabel('猫'), '猫');
  assert.equal(C.pieceLabel('  '), '?');
  assert.equal(C.pieceLabel('𐮷野家太郎'), '𐮷野家');
});

const CCFOLIA_SAMPLE = '{"kind":"character","data":{"name":"浦井 京介 (うらい きょうすけ)","initiative":40,"externalUrl":"https://iachara.com/view/14394807","iconUrl":"https://image.iaproject.app/55f766e7-802c-4ff2-b547-38559920d07b","commands":"CC<={SAN} 【正気度ロール】\\nCC<=65 【目星】\\n","status":[{"label":"HP","value":11,"max":11},{"label":"MP","value":10,"max":10},{"label":"SAN","value":57,"max":57},{"label":"幸運","value":60,"max":60}],"params":[{"label":"STR","value":"50"},{"label":"CON","value":"50"},{"label":"POW","value":"50"},{"label":"DEX","value":"40"},{"label":"APP","value":"50"},{"label":"SIZ","value":"65"},{"label":"INT","value":"80"},{"label":"EDU","value":"30"},{"label":"BLD","value":"0"},{"label":"MOV","value":"7"}]}}';

function ccChar(data) {
  return { kind: 'character', data: Object.assign({ name: 'テスト' }, data) };
}

test('parseCcfoliaCharacters: いあキャラのサンプルを駒に変換する', () => {
  const parts = C.parseCcfoliaCharacters(CCFOLIA_SAMPLE);
  assert.equal(parts.length, 1);
  const p = parts[0];
  assert.equal(p.name, '浦井 京介 (うらい きょうすけ)');
  assert.equal(p.dex, 40);
  assert.deepEqual(p.hp, { cur: 11, max: 11 });
  assert.deepEqual(p.mp, { cur: 10, max: 10 });
  assert.deepEqual(p.san, { cur: 57, max: 57 });
  assert.equal(p.image, 'https://image.iaproject.app/55f766e7-802c-4ff2-b547-38559920d07b');
  assert.equal(p.faction, undefined);
  assert.match(p.memo, /https:\/\/iachara\.com\/view\/14394807/);
  assert.match(p.memo, /幸運: 60\/60/);
  assert.match(p.memo, /STR 50 \/ CON 50 \/ POW 50 \/ DEX 40 \/ APP 50 \/ SIZ 65 \/ INT 80 \/ EDU 30 \/ BLD 0 \/ MOV 7/);
  assert.match(p.memo, /CC<=\{SAN\} 【正気度ロール】\nCC<=65 【目星】$/);

  const s = C.createDefaultState();
  const piece = C.addPiece(s, Object.assign({}, p, { faction: 'PC' }));
  assert.equal(piece.faction, 'PC');
  assert.equal(piece.dex, 40);
  assert.deepEqual(piece.san, { cur: 57, max: 57 });
  assert.equal(piece.memo, p.memo);
});

test('parseCcfoliaCharacters: オブジェクト・配列 (複数件)・data 無し形式を受け付ける', () => {
  const sample = JSON.parse(CCFOLIA_SAMPLE);
  assert.equal(C.parseCcfoliaCharacters(sample)[0].dex, 40);
  const parts = C.parseCcfoliaCharacters(JSON.stringify([sample, ccChar({ name: '探索者B', initiative: '75' })]));
  assert.deepEqual(parts.map((p) => [p.name, p.dex]), [['浦井 京介 (うらい きょうすけ)', 40], ['探索者B', 75]]);
  const direct = C.parseCcfoliaCharacters({ name: '直接形式', initiative: 33 });
  assert.deepEqual([direct[0].name, direct[0].dex], ['直接形式', 33]);
});

test('parseCcfoliaCharacters: 不正JSON・空入力・kind 不一致・名前なしは日本語エラー', () => {
  assert.throws(() => C.parseCcfoliaCharacters('{"kind":"character",'), /JSONとして読み取れません/);
  assert.throws(() => C.parseCcfoliaCharacters('   '), /貼り付けてください/);
  assert.throws(() => C.parseCcfoliaCharacters('[]'), /含まれていません/);
  assert.throws(() => C.parseCcfoliaCharacters('123'), /形式が正しくありません/);
  assert.throws(() => C.parseCcfoliaCharacters({ kind: 'scene', data: { name: 'x' } }), /kind が "character" ではありません（scene）/);
  assert.throws(() => C.parseCcfoliaCharacters({ kind: 'character' }), /data/);
  assert.throws(() => C.parseCcfoliaCharacters(ccChar({ name: '  ' })), /キャラクター名（name）がありません/);
});

test('parseCcfoliaCharacters: 前後の空白・改行・BOM付きの貼り付けを受け付け、JSON以外の文字列はエラー', () => {
  const parts = C.parseCcfoliaCharacters('\uFEFF\n  ' + CCFOLIA_SAMPLE + '\r\n\t');
  assert.deepEqual([parts[0].name, parts[0].dex], ['浦井 京介 (うらい きょうすけ)', 40]);
  assert.throws(() => C.parseCcfoliaCharacters('浦井 京介'), /JSONとして読み取れません/);
  assert.throws(() => C.parseCcfoliaCharacters(''), /貼り付けてください/);
  assert.throws(() => C.parseCcfoliaCharacters(null), /形式が正しくありません/);
});

test('parseCcfoliaCharacters: 配列の一部が壊れていれば全体をエラーにする', () => {
  const input = [ccChar({ name: 'A' }), { kind: 'character', data: { initiative: 10 } }, ccChar({ name: 'C' })];
  assert.throws(() => C.parseCcfoliaCharacters(input), /^Error: 2件目: キャラクター名/);
});

test('parseCcfoliaCharacters: initiative が無ければ params の DEX、それも無ければ 50', () => {
  const fromParam = C.parseCcfoliaCharacters(ccChar({ params: [{ label: 'STR', value: '60' }, { label: 'DEX', value: '65' }] }));
  assert.equal(fromParam[0].dex, 65);
  const badInit = C.parseCcfoliaCharacters(ccChar({ initiative: 'abc', params: [{ label: 'DEX', value: 12 }] }));
  assert.equal(badInit[0].dex, 12);
  assert.equal(C.parseCcfoliaCharacters(ccChar({}))[0].dex, 50);
});

test('parseCcfoliaCharacters: status に無い HP/MP/SAN は createPiece の既定値になる', () => {
  const [p] = C.parseCcfoliaCharacters(ccChar({ status: [{ label: 'HP', value: '8', max: '12' }] }));
  assert.deepEqual(p.hp, { cur: 8, max: 12 });
  assert.equal(p.mp, undefined);
  assert.equal(p.san, undefined);
  const piece = C.createPiece(p);
  assert.deepEqual(piece.mp, { cur: 10, max: 10 });
  assert.deepEqual(piece.san, { cur: 50, max: 50 });
});

test('parseCcfoliaCharacters: 危険な iconUrl は空にする', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html;base64,AAAA', 'vbscript:x']) {
    assert.equal(C.parseCcfoliaCharacters(ccChar({ iconUrl: bad }))[0].image, '', bad);
  }
  assert.equal(C.parseCcfoliaCharacters(ccChar({}))[0].image, '');
});

test('parseCcfoliaCharacters: メモは上限内に収め、URL・幸運・能力値を優先する', () => {
  const [p] = C.parseCcfoliaCharacters(ccChar({
    externalUrl: 'https://iachara.com/view/1',
    status: [{ label: '幸運', value: 45, max: 50 }],
    params: [{ label: 'STR', value: '50' }],
    commands: 'x'.repeat(5000)
  }));
  assert.equal(p.memo.length, C.LIMITS.maxMemo);
  assert.ok(p.memo.startsWith('いあキャラ: https://iachara.com/view/1\n幸運: 45/50\nSTR 50\n'));
});

test('addLog: 上限件数を超えると古いものから削除', () => {
  const s = C.createDefaultState();
  for (let i = 0; i < C.LIMITS.maxLog + 5; i++) C.addLog(s, 'info', 'log' + i, i);
  assert.equal(s.log.length, C.LIMITS.maxLog);
  assert.equal(s.log[0].text, 'log5');
});

test('History: 上限付きで直前の状態を取り出せる', () => {
  const h = new C.History(2);
  assert.equal(h.canUndo(), false);
  assert.equal(h.pop(), null);
  h.push('1');
  h.push('2');
  h.push('3');
  assert.equal(h.pop(), '3');
  assert.equal(h.pop(), '2');
  assert.equal(h.pop(), null);
});

test('isSecretFromPL / plVisibleName: 隠蔽・除外・マスク下はPLに名前も出さない', () => {
  const s = C.createDefaultState();
  const a = C.addPiece(s, { name: '探索者A', faction: 'PC', dex: 60 });
  const b = C.addPiece(s, { name: '待ち伏せ敵', faction: '敵', dex: 50 });
  assert.equal(C.isSecretFromPL(s, a), false);
  assert.equal(C.plVisibleName(s, a), '探索者A');
  b.hidden = true;
  assert.equal(C.isSecretFromPL(s, b), true);
  assert.equal(C.plVisibleName(s, b), '？？？');
  b.hidden = false;
  b.excluded = true;
  assert.equal(C.isSecretFromPL(s, b), true);
  b.excluded = false;
  C.setCellFlag(s.masks, b.x, b.y, true);
  assert.equal(C.isSecretFromPL(s, b), true);
  assert.equal(C.plVisibleName(s, null), '―');
});

test('isMoveWithinRadius: 斜め1マス扱いで範囲内外を判定する', () => {
  assert.equal(C.isMoveWithinRadius({ x: 2, y: 2 }, { x: 7, y: 7 }, 5), true);
  assert.equal(C.isMoveWithinRadius({ x: 2, y: 2 }, { x: 8, y: 2 }, 5), false);
  assert.equal(C.isMoveWithinRadius({ x: 2, y: 2 }, { x: 2, y: 2 }, 5), true);
});

test('History: undo/redo と新規操作での redo 破棄', () => {
  const h = new C.History(3);
  h.push('s0');
  h.push('s1');
  assert.equal(h.canRedo(), false);
  assert.equal(h.undo('s2'), 's1');
  assert.equal(h.canRedo(), true);
  assert.equal(h.redo('s1'), 's2');
  assert.equal(h.undo('s2'), 's1');
  h.push('sx'); // 新規操作でやり直し先は消える
  assert.equal(h.canRedo(), false);
  assert.equal(h.redo('sx'), null);
  assert.equal(h.undo('sy'), 'sx');
  assert.equal(h.undo('sx'), 's0');
  assert.equal(h.undo('s0'), null);
});

test('pushBackup: 世代ローテーションと同一内容の重複防止', () => {
  let list = [];
  for (let i = 1; i <= 7; i++) list = C.pushBackup(list, { t: i, json: 'state' + i }, 5);
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((e) => e.json), ['state3', 'state4', 'state5', 'state6', 'state7']);
  const same = C.pushBackup(list, { t: 99, json: 'state7' }, 5);
  assert.equal(same.length, 5);
  assert.equal(same[same.length - 1].t, 7);
  // 壊れた要素は落とす
  assert.equal(C.pushBackup([{ t: 'x' }, null], { t: 1, json: 'a' }, 5).length, 1);
});

test('PLロック: リンクにコードは含まれず、照合値だけで解除判定できる', () => {
  const link = C.buildPlLink('https://example.github.io/trpg-battle/?v=old#x', 'ひみつのことば');
  assert.match(link, /^https:\/\/example\.github\.io\/trpg-battle\/\?view=pl&lock=[0-9a-f]{32}$/);
  assert.equal(link.includes('ひみつ'), false);
  const token = C.parsePlLock(new URL(link).search).token;
  assert.equal(C.verifyUnlockCode('ひみつのことば', token), true);
  assert.equal(C.verifyUnlockCode('ちがうコード', token), false);
  assert.equal(C.verifyUnlockCode('', token), false);
  assert.equal(C.verifyUnlockCode('ひみつのことば', 'not-a-token'), false);
  // 同じコードは同じ照合値、違うコードは違う照合値
  assert.equal(C.hashUnlockCode('abcd'), C.hashUnlockCode('abcd'));
  assert.notEqual(C.hashUnlockCode('abcd'), C.hashUnlockCode('abce'));
});

test('PLロック: URL指定・前回ロック中はPL固定、通常URLは自由', () => {
  const token = C.hashUnlockCode('code1234');
  // PL用リンクで開いた場合
  assert.deepEqual(
    C.decideInitialView({ search: '?view=pl&lock=' + token, storedViewMode: 'KP', storedToken: null }),
    { viewMode: 'PL', plLocked: true, lockToken: token });
  // 再読み込み (パラメータなしでも前回ロック中なら固定継続)
  assert.deepEqual(
    C.decideInitialView({ search: '', storedViewMode: 'PL', storedToken: token }),
    { viewMode: 'PL', plLocked: true, lockToken: token });
  // 通常URL・ロックなしはKPで自由
  assert.deepEqual(
    C.decideInitialView({ search: '', storedViewMode: 'KP', storedToken: null }),
    { viewMode: 'KP', plLocked: false, lockToken: null });
  // view=pl のみ (ロックなし) は固定されない
  assert.deepEqual(
    C.decideInitialView({ search: '?view=pl', storedViewMode: 'KP', storedToken: null }),
    { viewMode: 'PL', plLocked: false, lockToken: null });
  // 壊れた lock 値は無視される
  assert.equal(C.decideInitialView({ search: '?view=pl&lock=xyz', storedViewMode: 'KP', storedToken: null }).plLocked, false);
  assert.equal(C.decideInitialView({ search: '', storedViewMode: 'KP', storedToken: 'broken' }).plLocked, false);
});

test('アニメーション: スライド時間は距離で伸び上限で止まる', () => {
  assert.equal(C.slideDurationMs({ x: 0, y: 0 }, { x: 0, y: 0 }), 0);
  const near = C.slideDurationMs({ x: 0, y: 0 }, { x: 2, y: 0 }); // A1→C1
  const far = C.slideDurationMs({ x: 0, y: 0 }, { x: 9, y: 7 });
  assert.ok(near >= 300 && near < far, near + ' < ' + far);
  assert.equal(C.slideDurationMs({ x: 0, y: 0 }, { x: 60, y: 60 }), 650);
});

test('アニメーション: 設定未設定なら reduced-motion を尊重する', () => {
  assert.equal(C.animationsEnabled(null, false), true);
  assert.equal(C.animationsEnabled(null, true), false);
  assert.equal(C.animationsEnabled(true, true), true); // 明示オンは優先
  assert.equal(C.animationsEnabled(false, false), false);
});

test('アニメーション差分: 移動・数値・追加・行動中・ラウンドを検知し秘匿フラグを運ぶ', () => {
  const snap = (pieces, round, currentId) => ({ pieces, round, currentId });
  const piece = (id, x, y, hp, secret) => ({
    id, x, y, faction: '敵', secret: !!secret,
    hp: { cur: hp }, mp: { cur: 5 }, san: { cur: 50 }
  });
  const prev = snap([piece('a', 0, 0, 10), piece('b', 3, 3, 8, true)], 1, 'a');
  const next = snap([piece('a', 2, 0, 7), piece('b', 4, 3, 8, true), piece('c', 1, 1, 10)], 2, 'b');
  const d = C.diffForAnimation(prev, next);
  assert.deepEqual(d.moves.map((m) => [m.id, m.from, m.to, m.secretBefore]), [
    ['a', { x: 0, y: 0 }, { x: 2, y: 0 }, false],
    ['b', { x: 3, y: 3 }, { x: 4, y: 3 }, true]
  ]);
  assert.deepEqual(d.statChanges, [
    { id: 'a', stat: 'hp', delta: -3, faction: '敵', secretBefore: false, secretAfter: false }
  ]);
  assert.deepEqual(d.added, [{ id: 'c', secret: false }]);
  assert.equal(d.roundChanged, true);
  assert.equal(d.round, 2);
  assert.equal(d.currentChanged, true);
  assert.equal(d.currentId, 'b');
  // 変化なし・不正入力では空差分
  const none = C.diffForAnimation(prev, prev);
  assert.deepEqual([none.moves.length, none.statChanges.length, none.roundChanged], [0, 0, false]);
  assert.equal(C.diffForAnimation(null, next).moves.length, 0);
});

test('状態異常: 残りラウンドがラウンド更新で減り、切れたら通知対象になる', () => {
  const s = C.createDefaultState();
  const p = C.addPiece(s, { name: 'A', statuses: [{ name: '毒', rounds: 2 }, { name: '伏せ', rounds: null }] });
  C.startNewRound(s);
  assert.deepEqual(p.statuses, [{ name: '毒', rounds: 1 }, { name: '伏せ', rounds: null }]);
  C.startNewRound(s);
  assert.deepEqual(p.statuses, [{ name: '伏せ', rounds: null }]);
  assert.equal(s.lastExpired[0].name, '毒');
});

test('技能判定: CoC7版の成功度とボーナス/ペナルティ', () => {
  const seq = (vals) => { let i = 0; return () => vals[i++]; };
  assert.equal(C.rollSkillCheck(50, 0, seq([0.0, 0.0])).level, 'fumble'); // 100
  assert.equal(C.rollSkillCheck(50, 0, seq([0.1, 0.0])).level, 'critical'); // 01
  assert.equal(C.rollSkillCheck(50, 0, seq([0.0, 0.1])).level, 'extreme'); // 10
  assert.equal(C.rollSkillCheck(50, 0, seq([0.5, 0.2])).level, 'hard'); // 25
  assert.equal(C.rollSkillCheck(50, 0, seq([0.0, 0.4])).level, 'regular'); // 40
  assert.equal(C.rollSkillCheck(50, 0, seq([0.0, 0.6])).level, 'fail'); // 60
  assert.equal(C.rollSkillCheck(40, 0, seq([0.6, 0.9])).level, 'fumble'); // 96・技能50未満
  const bonus = C.rollSkillCheck(50, 1, seq([0.5, 0.8, 0.2])); // 一の位5、十の位8/2→2
  assert.equal(bonus.value, 25);
  const penalty = C.rollSkillCheck(50, -1, seq([0.5, 0.8, 0.2]));
  assert.equal(penalty.value, 85);
});

test('壁・MOV・大型駒: 到達範囲が壁で遮断され、駒ごとのMOVが優先される', () => {
  const s = C.createDefaultState();
  const p = C.addPiece(s, { name: 'A', x: 0, y: 0 });
  s.walls = ['1,0', '1,1', '1,2'];
  assert.equal(C.canMoveTo(s, p, { x: 2, y: 0 }, 5, false), false);
  assert.equal(C.canMoveTo(s, p, { x: 1, y: 0 }, 5, false), false);
  assert.equal(C.canMoveTo(s, p, { x: 0, y: 3 }, 5, false), true);
  p.mov = 1;
  assert.equal(C.canMoveTo(s, p, { x: 0, y: 3 }, 5, false), false);
  const big = C.addPiece(s, { name: '巨', x: 3, y: 3, size: 2, facing: 2 });
  assert.equal(C.pieceAt(s, 4, 4).id, big.id);
  assert.equal(C.pieceCells(big).length, 4);
});

test('HP0は順送りで飛ばし、設定オフ・回復で戻る。待機は末尾へ送る', () => {
  const s = C.createDefaultState();
  const a = C.addPiece(s, { name: 'A', dex: 90, hp: { cur: 0, max: 10 } });
  const b = C.addPiece(s, { name: 'B', dex: 80 });
  const c = C.addPiece(s, { name: 'C', dex: 70 });
  assert.equal(C.currentActor(s).id, b.id);
  assert.equal(C.countInTurn(s), 2);
  a.hp.cur = 3;
  assert.equal(C.countInTurn(s), 3);
  s.downSkip = false; a.hp.cur = 0;
  assert.equal(C.countInTurn(s), 3);
  s.downSkip = true; a.hp.cur = 3;
  assert.equal(C.delayTurn(s, b.id), true);
  assert.equal(s.order[s.order.length - 1], b.id);
  assert.equal(C.currentActor(s).id, c.id);
});

test('いあキャラ上書き: 位置を維持して数値を更新する。ログ上限は5000', () => {
  const s = C.createDefaultState();
  const p = C.addPiece(s, { name: '探索者', x: 2, y: 2, hp: { cur: 5, max: 10 } });
  C.mergeImportedPiece(p, { name: '探索者', dex: 77, hp: { cur: 9, max: 12 } }, 'PC');
  assert.deepEqual([p.x, p.y, p.dex, p.hp.cur], [2, 2, 77, 9]);
  assert.equal(C.LIMITS.maxLog, 5000);
});

test('サンプル戦闘: 探索者・敵・壁・マスク・状態・隠蔽が入り正規化を通る', () => {
  const s = C.createSampleState();
  assert.equal(s.pieces.length, 6);
  assert.equal(s.pieces.filter((p) => p.faction === 'PC').length, 2);
  assert.equal(s.pieces.filter((p) => p.faction === '敵').length, 3);
  assert.ok(s.walls.length > 0 && s.masks.length > 0 && s.warnings.length > 0);
  assert.ok(s.pieces.some((p) => p.hidden));
  assert.ok(s.pieces.some((p) => (p.statuses || []).some((st) => st.name === '毒' && st.rounds === 2)));
  assert.ok(s.pieces.some((p) => p.size === 2));
  const round = C.normalizeState(JSON.parse(JSON.stringify(s)));
  assert.equal(round.pieces.length, 6);
  assert.ok(C.currentActor(s));
});

test('ショートカット: 通常キーと誤発火防止・PL不可', () => {
  const kp = { isPL: false, isTyping: false, hasSelection: true, attackMode: false };
  assert.equal(C.shortcutAction({ key: ' ' }, kp), 'next');
  assert.equal(C.shortcutAction({ key: 'Enter' }, kp), 'next');
  assert.equal(C.shortcutAction({ key: 'a' }, kp), 'attack');
  assert.equal(C.shortcutAction({ key: 'ArrowRight' }, kp), 'move:1,0');
  assert.equal(C.shortcutAction({ key: 'Escape' }, kp), 'cancel');
  assert.equal(C.shortcutAction({ key: 'z', ctrlKey: true }, kp), 'undo');
  assert.equal(C.shortcutAction({ key: 'Z', ctrlKey: true, shiftKey: true }, kp), 'redo');
  // 入力中・PL・選択なし・長押しリピートでは発火しない
  assert.equal(C.shortcutAction({ key: ' ' }, { ...kp, isTyping: true }), null);
  assert.equal(C.shortcutAction({ key: 'a' }, { ...kp, isTyping: true }), null);
  assert.equal(C.shortcutAction({ key: 'z', ctrlKey: true }, { ...kp, isTyping: true }), null);
  assert.equal(C.shortcutAction({ key: ' ' }, { ...kp, isPL: true }), null);
  assert.equal(C.shortcutAction({ key: 'a' }, { ...kp, isPL: true }), null);
  assert.equal(C.shortcutAction({ key: 'ArrowUp' }, { ...kp, isPL: true }), null);
  assert.equal(C.shortcutAction({ key: 'a' }, { ...kp, hasSelection: false }), null);
  assert.equal(C.shortcutAction({ key: ' ', repeat: true }, kp), null);
  // PLでもEscの中止だけは可
  assert.equal(C.shortcutAction({ key: 'Escape' }, { isPL: true, isTyping: false, hasSelection: true, attackMode: true }), 'cancel');
});

test('adjustStat: クイック増減と上限下限', () => {
  const s = stateWith([{ name: 'A', hp: { cur: 10, max: 12 } }]);
  const p = s.pieces[0];
  assert.deepEqual(C.adjustStat(p, 'hp', -5), { old: 10, value: 5 });
  assert.deepEqual(C.adjustStat(p, 'hp', 5), { old: 5, value: 10 });
  assert.equal(C.adjustStat(p, 'hp', 0), null);
  assert.equal(C.adjustStat(p, 'dex', -1), null);
  assert.equal(p.hp.cur, 10);
});

test('フェーズ制: 移動3→行動1→次のキャラのサイクル', () => {
  const s = C.createSampleState();
  let info = C.phaseInfo(s);
  assert.equal(info.mode, 'phase');
  assert.equal(info.stage, 'move');
  assert.equal(info.moveLeft, 3);
  assert.equal(info.actionLeft, 1);
  const cur = C.currentActor(s);
  assert.equal(cur.name, '探索者A'); // サンプルは探索者から始まる
  // 行動フェーズ前は攻撃不可、他の駒は移動不可
  assert.equal(C.phaseActionCheck(s, cur.id).ok, false);
  const other = s.pieces.find(p => p.id !== cur.id);
  assert.equal(C.phaseMoveCheck(s, other, { x: other.x + 1, y: other.y }).reason, 'not-current');
  // 2マス移動→残り1、さらに1マスで自動的に行動フェーズへ
  const chk = C.phaseMoveCheck(s, cur, { x: cur.x + 2, y: cur.y });
  assert.equal(chk.ok, true); assert.equal(chk.cost, 2);
  C.movePiece(s, cur.id, cur.x + 2, cur.y);
  assert.deepEqual(C.spendMovePoints(s, chk.cost), { ok: true, stage: 'move', moveLeft: 1 });
  assert.equal(C.phaseMoveCheck(s, cur, { x: cur.x + 2, y: cur.y }).ok, false); // 残り1では届かない
  const chk2 = C.phaseMoveCheck(s, cur, { x: cur.x + 1, y: cur.y });
  assert.equal(chk2.cost, 1);
  C.movePiece(s, cur.id, cur.x + 1, cur.y);
  assert.equal(C.spendMovePoints(s, 1).stage, 'action');
  // 行動フェーズでは移動不可、行動は1回で次のキャラへ
  assert.equal(C.phaseMoveCheck(s, cur, { x: cur.x, y: cur.y + 1 }).reason, 'not-move-phase');
  assert.equal(C.phaseActionCheck(s, cur.id).ok, true);
  const spent = C.spendActionPoint(s);
  assert.equal(spent.ok, true);
  assert.ok(spent.turn);
  info = C.phaseInfo(s);
  assert.equal(info.stage, 'move');
  assert.equal(info.moveLeft, 3);
  assert.notEqual(C.currentActor(s).id, cur.id);
});

test('フェーズ制: 移動を終える/行動を終える、全員終わるとラウンド更新、MOV尊重', () => {
  const s = stateWith([{ name: 'A', dex: 60, mov: 2 }, { name: 'B', dex: 50 }]);
  C.resetPhase(s);
  assert.equal(C.phaseInfo(s).moveLeft, 2); // 駒ごとMOV
  assert.equal(C.advancePhase(s).stage, 'action'); // 移動せず終える
  const r = C.advancePhase(s); // 行動せず終える→次のキャラ
  assert.ok(r.turn); assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.phaseInfo(s).moveLeft, 3); // 既定3
  C.advancePhase(s); C.advancePhase(s);
  assert.equal(s.round, 2);
  assert.equal(C.currentActor(s).name, 'A');
  assert.equal(C.phaseInfo(s).stage, 'move');
});

test('フェーズ制: 移動フェーズ中に行動者がHP0になったら1回で次のキャラへ', () => {
  const s = stateWith([{ name: 'A', dex: 60, hp: { cur: 10, max: 10 } }, { name: 'B', dex: 50 }]);
  C.resetPhase(s);
  assert.equal(C.currentActor(s).name, 'A');
  assert.equal(C.phaseInfo(s).stage, 'move');
  const a = C.currentActor(s);
  a.hp.cur = 0; // 移動フェーズ中に行動不能
  assert.equal(C.currentActor(s), null);
  const r = C.advancePhase(s); // 1回で直接Bへ（行動フェーズを挟まない）
  assert.ok(r.turn);
  assert.equal(C.currentActor(s).name, 'B');
  assert.equal(C.phaseInfo(s).stage, 'move');
});

test('フェーズ制: 自由モードでは制限なし、壁は移動コストに効く', () => {
  const s = stateWith([{ name: 'A', dex: 60, x: 1, y: 1 }]);
  s.walls = ['2,1', '2,0', '2,2'];
  C.resetPhase(s);
  const a = C.currentActor(s);
  assert.equal(C.phaseMoveCheck(s, a, { x: 3, y: 1 }).ok, false); // 壁の向こうは3マスで届かない
  C.setPhaseMode(s, false);
  assert.equal(C.phaseInfo(s).mode, 'free');
  assert.equal(C.phaseMoveCheck(s, a, { x: 3, y: 1 }).ok, true);
  assert.equal(C.phaseActionCheck(s, a.id).ok, true);
  assert.equal(C.spendActionPoint(s).turn, null); // 自由モードでは自動で進まない
  // 旧データ（phaseなし）はフェーズ制で正規化される
  const old = C.normalizeState({ pieces: [{ name: 'X' }], order: [] });
  assert.equal(old.phase.mode, 'phase');
  assert.equal(old.phase.moveLeft, 3);
});
