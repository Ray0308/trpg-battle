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
