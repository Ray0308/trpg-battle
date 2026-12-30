/*
 * クトゥルフTRPG 戦闘可視化ページ: 状態操作・ダイス・範囲計算の純粋ロジック。
 * DOM に依存しないため、ブラウザ (window.BattleCore) と Node (require) の両方で使える。
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.BattleCore = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var STATE_VERSION = 1;
  var FACTIONS = ['PC', 'NPC', '敵', 'その他'];
  var METRICS = ['chebyshev', 'manhattan', 'euclid'];
  var LIMITS = {
    minCols: 4, maxCols: 60,
    minRows: 4, maxRows: 60,
    minCell: 24, maxCell: 120,
    maxRadius: 60,
    maxLog: 5000,
    maxDiceTerms: 20,
    maxDiceCount: 100,
    maxDiceSides: 1000,
    maxDiceConst: 100000,
    maxStat: 9999,
    minStat: -9999,
    maxName: 40,
    maxMemo: 2000,
    maxImage: 3000000
  };

  function toInt(value, def, min, max) {
    var n = typeof value === 'number' ? value : parseInt(value, 10);
    if (!isFinite(n)) n = def;
    n = Math.trunc(n);
    if (n < min) n = min;
    if (n > max) n = max;
    return n;
  }

  function toStr(value, maxLen) {
    if (value === null || value === undefined) return '';
    var s = typeof value === 'string' ? value : String(value);
    return s.length > maxLen ? s.slice(0, maxLen) : s;
  }

  var idCounter = 0;
  function genId() {
    idCounter = (idCounter + 1) % 1679616;
    return 'p' + Date.now().toString(36) + idCounter.toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function cellKey(x, y) {
    return x + ',' + y;
  }

  function parseCellKey(key) {
    if (typeof key !== 'string') return null;
    var m = /^(\d+),(\d+)$/.exec(key);
    if (!m) return null;
    return { x: parseInt(m[1], 10), y: parseInt(m[2], 10) };
  }

  /** 列番号 (0始まり) を A, B, ..., Z, AA, AB ... に変換する。 */
  function columnLabel(x) {
    var n = x + 1;
    var s = '';
    while (n > 0) {
      var r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function cellLabel(x, y) {
    return columnLabel(x) + (y + 1);
  }

  /** 画像として扱ってよい参照か。javascript: 等のスキームは拒否する。 */
  function isSafeImageSrc(src) {
    if (typeof src !== 'string') return false;
    var s = src.trim();
    if (s === '') return true;
    if (/^https?:\/\//i.test(s)) return true;
    if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(s)) return true;
    // スキームを持たない相対パス (例: assets/koma.png)
    return !/^[a-z][a-z0-9+.-]*:/i.test(s);
  }

  function sanitizeImage(src) {
    var s = toStr(src, LIMITS.maxImage).trim();
    return isSafeImageSrc(s) ? s : '';
  }

  function initials(name) {
    var s = toStr(name, LIMITS.maxName).trim();
    if (!s) return '?';
    if (/^[\x20-\x7e]+$/.test(s)) {
      var words = s.split(/\s+/).filter(Boolean);
      if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
      return s.slice(0, 2).toUpperCase();
    }
    return Array.from(s.replace(/\s+/g, '')).slice(0, 2).join('');
  }

  /** 盤面の駒ラベル用に名前の頭3文字だけを返す (見切れ防止)。フルネームは行動順・編集欄で確認する。 */
  function pieceLabel(name) {
    var s = toStr(name, LIMITS.maxName).trim();
    if (!s) return '?';
    return Array.from(s).slice(0, 3).join('');
  }

  function normalizeStat(raw, defMax) {
    var obj = raw && typeof raw === 'object' ? raw : {};
    var max = toInt(obj.max, defMax, 0, LIMITS.maxStat);
    var cur = toInt(obj.cur, max, LIMITS.minStat, LIMITS.maxStat);
    return { cur: cur, max: max };
  }

  var STATUS_PRESETS = ['毒','気絶','伏せ','組み付き','出血','炎上','恐怖','魅了','麻痺','盲目'];
  function normalizeStatuses(list) {
    var out = [];
    (Array.isArray(list) ? list : []).slice(0, 12).forEach(function (st) {
      if (!st || typeof st !== 'object') return;
      var name = toStr(st.name, 20).trim();
      if (!name) return;
      var rounds = (st.rounds === null || st.rounds === undefined || st.rounds === '') ? null
        : toInt(st.rounds, 1, 0, 999);
      out.push({ name: name, rounds: rounds });
    });
    return out;
  }
  function statusIcon(name) {
    var map = { '毒':'☠','気絶':'💫','伏せ':'⬇','組み付き':'🤼','出血':'🩸','炎上':'🔥','恐怖':'😱','魅了':'💗','麻痺':'⚡','盲目':'👁' };
    return map[name] || '◆';
  }

  function createPiece(partial, board) {
    var p = partial && typeof partial === 'object' ? partial : {};
    var b = board || { cols: LIMITS.maxCols, rows: LIMITS.maxRows };
    var name = toStr(p.name, LIMITS.maxName).trim();
    return {
      id: typeof p.id === 'string' && p.id ? toStr(p.id, 64) : genId(),
      name: name || '名無し',
      faction: FACTIONS.indexOf(p.faction) >= 0 ? p.faction : 'その他',
      dex: toInt(p.dex, 50, 0, 999),
      hp: normalizeStat(p.hp, 10),
      mp: normalizeStat(p.mp, 10),
      san: normalizeStat(p.san, 50),
      memo: toStr(p.memo, LIMITS.maxMemo),
      image: sanitizeImage(p.image),
      x: toInt(p.x, 0, 0, Math.max(0, b.cols - toInt(p.size, 1, 1, 4))),
      y: toInt(p.y, 0, 0, Math.max(0, b.rows - toInt(p.size, 1, 1, 4))),
      hidden: p.hidden === true,
      casting: p.casting === true,
      acted: p.acted === true,
      excluded: p.excluded === true,
      mov: (p.mov === null || p.mov === undefined || p.mov === '') ? null : toInt(p.mov, 5, 0, 30),
      size: toInt(p.size, 1, 1, 4),
      facing: toInt(p.facing, 0, 0, 7),
      statuses: normalizeStatuses(p.statuses)
    };
  }

  function createDefaultState() {
    return {
      version: STATE_VERSION,
      board: { cols: 12, rows: 10, cellSize: 56, background: '', bgScale: 100, bgX: 0, bgY: 0 },
      pieces: [],
      order: [],
      currentIndex: 0,
      activePinned: false,
      round: 1,
      masks: [],
      warnings: [],
      walls: [],
      downSkip: true,
      phase: { mode: 'phase', stage: 'move', moveLeft: 3, actionLeft: 1, actorId: null },
      range: { show: false, radius: 3, metric: 'chebyshev' },
      log: []
    };
  }

  function normalizeBoard(raw) {
    var b = raw && typeof raw === 'object' ? raw : {};
    return {
      cols: toInt(b.cols, 12, LIMITS.minCols, LIMITS.maxCols),
      rows: toInt(b.rows, 10, LIMITS.minRows, LIMITS.maxRows),
      cellSize: toInt(b.cellSize, 56, LIMITS.minCell, LIMITS.maxCell),
      background: sanitizeImage(b.background),
      bgScale: toInt(b.bgScale, 100, 20, 400),
      bgX: toInt(b.bgX, 0, -2000, 2000),
      bgY: toInt(b.bgY, 0, -2000, 2000)
    };
  }

  function normalizeCellList(list, board) {
    var seen = {};
    var out = [];
    if (!Array.isArray(list)) return out;
    list.forEach(function (key) {
      var c = parseCellKey(key);
      if (!c || c.x >= board.cols || c.y >= board.rows) return;
      var k = cellKey(c.x, c.y);
      if (seen[k]) return;
      seen[k] = true;
      out.push(k);
    });
    return out;
  }

  /** 外部 (localStorage / JSON ファイル) から来た状態を検証し、欠損を既定値で補う。 */
  function normalizeState(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('戦闘データの形式が正しくありません');
    }
    if (raw.format === 'trpg-battle' && raw.state) raw = raw.state;
    var state = createDefaultState();
    state.board = normalizeBoard(raw.board);

    var ids = {};
    (Array.isArray(raw.pieces) ? raw.pieces : []).forEach(function (p) {
      if (!p || typeof p !== 'object') return;
      var piece = createPiece(p, state.board);
      if (ids[piece.id]) piece.id = genId();
      ids[piece.id] = true;
      state.pieces.push(piece);
    });

    var seenOrder = {};
    (Array.isArray(raw.order) ? raw.order : []).forEach(function (id) {
      if (typeof id === 'string' && ids[id] && !seenOrder[id]) {
        seenOrder[id] = true;
        state.order.push(id);
      }
    });
    var missing = state.pieces.filter(function (p) { return !seenOrder[p.id]; });
    stableSortByDex(missing).forEach(function (p) { state.order.push(p.id); });

    state.currentIndex = toInt(raw.currentIndex, 0, 0, Math.max(0, state.order.length - 1));
    state.round = toInt(raw.round, 1, 1, 99999);
    // activePinned の無い旧データでも、開始前に先頭以外が行動中なら KP の手動指定として扱う
    state.activePinned = raw.activePinned === true || (!isBattleStarted(state) &&
      isInTurn(state, state.order[state.currentIndex]) && state.currentIndex !== firstInTurnIndex(state));
    if (!isInTurn(state, state.order[state.currentIndex])) {
      if (!keepsCurrent(state)) {
        state.currentIndex = firstInTurnIndex(state);
      } else {
        var nextIdx = findInTurnIndex(state, state.currentIndex + 1, true);
        state.currentIndex = nextIdx >= 0 ? nextIdx : 0;
      }
    }
    state.masks = normalizeCellList(raw.masks, state.board);
    state.warnings = normalizeCellList(raw.warnings, state.board);
    state.walls = normalizeCellList(raw.walls, state.board);
    state.downSkip = raw.downSkip !== false;
    state.phase = normalizePhase(raw.phase);
    syncPhaseActor(state, false);

    var r = raw.range && typeof raw.range === 'object' ? raw.range : {};
    state.range = {
      show: r.show === true,
      radius: toInt(r.radius, 3, 0, LIMITS.maxRadius),
      metric: METRICS.indexOf(r.metric) >= 0 ? r.metric : 'chebyshev'
    };

    state.log = (Array.isArray(raw.log) ? raw.log : [])
      .filter(function (e) { return e && typeof e === 'object' && typeof e.text === 'string'; })
      .slice(-LIMITS.maxLog)
      .map(function (e) {
        return {
          t: typeof e.t === 'number' && isFinite(e.t) ? e.t : 0,
          type: toStr(e.type, 20) || 'info',
          text: toStr(e.text, 500)
        };
      });
    return state;
  }

  function getPiece(state, id) {
    for (var i = 0; i < state.pieces.length; i++) {
      if (state.pieces[i].id === id) return state.pieces[i];
    }
    return null;
  }

  function pieceCells(p) {
    var out = [];
    for (var dy = 0; dy < (p.size || 1); dy++)
      for (var dx = 0; dx < (p.size || 1); dx++) out.push({ x: p.x + dx, y: p.y + dy });
    return out;
  }
  function pieceAt(state, x, y, excludeId) {
    for (var i = 0; i < state.pieces.length; i++) {
      var p = state.pieces[i];
      if (p.id !== excludeId && x >= p.x && x < p.x + (p.size || 1) && y >= p.y && y < p.y + (p.size || 1)) return p;
    }
    return null;
  }
  function isWall(state, x, y) { return hasCell(state.walls || [], x, y); }
  function footprintBlocked(state, x, y, size) {
    for (var dy = 0; dy < size; dy++) for (var dx = 0; dx < size; dx++)
      if (isWall(state, x + dx, y + dy)) return true;
    return false;
  }
  /** 壁を避けて到達できるマス (BFS、斜め可・壁の角抜け不可)。戻り値 [{x,y,d}] d=歩数。 */
  function reachableCells(state, piece, radius) {
    var size = piece.size || 1;
    var seen = {}; var out = [];
    var q = [{ x: piece.x, y: piece.y, d: 0 }];
    seen[cellKey(piece.x, piece.y)] = true;
    while (q.length) {
      var cur = q.shift();
      if (cur.d > 0) out.push(cur);
      if (cur.d >= radius) continue;
      for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        var nx = cur.x + dx, ny = cur.y + dy;
        if (nx < 0 || ny < 0 || nx + size > state.board.cols || ny + size > state.board.rows) continue;
        if (seen[cellKey(nx, ny)]) continue;
        if (footprintBlocked(state, nx, ny, size)) continue;
        if (dx && dy && (footprintBlocked(state, cur.x + dx, cur.y, size) || footprintBlocked(state, cur.x, cur.y + dy, size))) continue;
        seen[cellKey(nx, ny)] = true;
        q.push({ x: nx, y: ny, d: cur.d + 1 });
      }
    }
    return out;
  }
  function moveRadiusOf(state, piece, commonRadius) {
    return (piece && piece.mov !== null && piece.mov !== undefined) ? piece.mov : commonRadius;
  }
  function canMoveTo(state, piece, to, commonRadius, free) {
    if (!piece || !to) return false;
    var size = piece.size || 1;
    if (to.x < 0 || to.y < 0 || to.x + size > state.board.cols || to.y + size > state.board.rows) return false;
    if (free) return true;
    if (footprintBlocked(state, to.x, to.y, size)) return false;
    var r = moveRadiusOf(state, piece, commonRadius);
    return reachableCells(state, piece, r).some(function (c) { return c.x === to.x && c.y === to.y; });
  }

  function findFreeCell(state) {
    for (var y = 0; y < state.board.rows; y++) {
      for (var x = 0; x < state.board.cols; x++) {
        if (!pieceAt(state, x, y) && !isWall(state, x, y)) return { x: x, y: y };
      }
    }
    return { x: 0, y: 0 };
  }

  function stableSortByDex(pieces) {
    return pieces
      .map(function (p, i) { return { p: p, i: i }; })
      .sort(function (a, b) { return (b.p.dex - a.p.dex) || (a.i - b.i); })
      .map(function (e) { return e.p; });
  }

  /** 順送りの対象か (駒が存在し、除外されていない)。 */
  function isInTurn(state, id) {
    var p = typeof id === 'string' ? getPiece(state, id) : null;
    if (!p || p.excluded) return false;
    if (state.downSkip !== false && p.hp.max > 0 && p.hp.cur <= 0) return false;
    return true;
  }

  /** 行動順の from 番目から順送り対象を探す。wrap なら末尾の次は先頭から続ける。無ければ -1。 */
  function findInTurnIndex(state, from, wrap) {
    var n = state.order.length;
    for (var k = 0; k < n; k++) {
      var i = from + k;
      if (i >= n) {
        if (!wrap) return -1;
        i -= n;
      }
      if (isInTurn(state, state.order[i])) return i;
    }
    return -1;
  }

  function firstInTurnIndex(state) {
    return Math.max(0, findInTurnIndex(state, 0, false));
  }

  /** 順送り対象 (除外されていない駒) の数。 */
  function countInTurn(state) {
    return state.order.filter(function (id) { return isInTurn(state, id); }).length;
  }

  function currentId(state) {
    var id = state.order.length ? state.order[state.currentIndex] : null;
    return isInTurn(state, id) ? id : null;
  }

  function currentActor(state) {
    var id = currentId(state);
    return id ? getPiece(state, id) : null;
  }

  function nextActor(state) {
    var i = findInTurnIndex(state, state.currentIndex + 1, true);
    return i >= 0 ? getPiece(state, state.order[i]) : null;
  }

  /** ラウンド2以降、または誰かが行動済みなら戦闘中とみなす。 */
  function isBattleStarted(state) {
    return state.round > 1 || state.pieces.some(function (p) { return p.acted; });
  }

  /** 行動順の変更で行動中を動かさないか。戦闘中、または開始前でも KP が行動中を明示指定 (setActive) した場合。 */
  function keepsCurrent(state) {
    return state.activePinned === true || isBattleStarted(state);
  }

  /** 行動順の変更後に行動中を決め直す。戦闘中・明示指定中は元の行動中の駒を維持し、それ以外の開始前は先頭 (除外中を除く) を行動中にする。 */
  function restoreCurrent(state, id) {
    if (!keepsCurrent(state)) {
      state.currentIndex = firstInTurnIndex(state);
      return;
    }
    var idx = id ? state.order.indexOf(id) : -1;
    if (idx >= 0) {
      state.currentIndex = idx;
      return;
    }
    var from = Math.min(state.currentIndex, Math.max(0, state.order.length - 1));
    state.currentIndex = Math.max(0, findInTurnIndex(state, from, true));
  }


  // ---------- フェーズ制ターン (移動3マス → 行動1回 → 次のキャラ) ----------
  var BASE_MOVE_POINTS = 3;
  var BASE_ACTION_POINTS = 1;
  function normalizePhase(raw) {
    var ph = raw && typeof raw === 'object' ? raw : {};
    return {
      mode: ph.mode === 'free' ? 'free' : 'phase',
      stage: ph.stage === 'action' ? 'action' : 'move',
      moveLeft: toInt(ph.moveLeft, BASE_MOVE_POINTS, 0, 30),
      actionLeft: toInt(ph.actionLeft, BASE_ACTION_POINTS, 0, 9),
      actorId: typeof ph.actorId === 'string' ? ph.actorId : null
    };
  }
  function movePointsOf(piece) {
    return (piece && piece.mov !== null && piece.mov !== undefined) ? piece.mov : BASE_MOVE_POINTS;
  }
  /** 現在の行動者に合わせてフェーズを初期化する。行動者が変わっていたら移動フェーズから。 */
  function resetPhase(state) {
    var cur = currentActor(state);
    state.phase = normalizePhase(state.phase);
    state.phase.stage = 'move';
    state.phase.moveLeft = cur ? movePointsOf(cur) : BASE_MOVE_POINTS;
    state.phase.actionLeft = BASE_ACTION_POINTS;
    state.phase.actorId = cur ? cur.id : null;
    return state.phase;
  }
  function syncPhaseActor(state, force) {
    state.phase = normalizePhase(state.phase);
    var cur = currentActor(state);
    var curId = cur ? cur.id : null;
    if (force || state.phase.actorId !== curId) resetPhase(state);
    return state.phase;
  }
  function phaseInfo(state) {
    syncPhaseActor(state, false);
    var cur = currentActor(state);
    return {
      mode: state.phase.mode, stage: state.phase.stage,
      moveLeft: state.phase.moveLeft, actionLeft: state.phase.actionLeft,
      actorId: cur ? cur.id : null, actor: cur,
      moveMax: cur ? movePointsOf(cur) : BASE_MOVE_POINTS
    };
  }
  function isPhaseMode(state) { return normalizePhase(state.phase).mode === 'phase'; }
  function setPhaseMode(state, on) {
    state.phase = normalizePhase(state.phase);
    state.phase.mode = on ? 'phase' : 'free';
    resetPhase(state);
    return state.phase;
  }
  /** 移動コスト (壁を避けた歩数)。到達不可・現在地は null。 */
  function moveCost(state, piece, to, radius) {
    if (!piece || !to || (to.x === piece.x && to.y === piece.y)) return null;
    var hit = reachableCells(state, piece, radius).filter(function (c) { return c.x === to.x && c.y === to.y; })[0];
    return hit ? hit.d : null;
  }
  /** フェーズ制で移動できるか。戻り値 {ok, cost, reason} */
  function phaseMoveCheck(state, piece, to) {
    var info = phaseInfo(state);
    if (info.mode !== 'phase') return { ok: true, cost: null };
    if (!piece || piece.id !== info.actorId) return { ok: false, reason: 'not-current' };
    if (info.stage !== 'move') return { ok: false, reason: 'not-move-phase' };
    if (info.moveLeft <= 0) return { ok: false, reason: 'no-move-points' };
    var cost = moveCost(state, piece, to, info.moveLeft);
    if (cost === null) return { ok: false, reason: 'unreachable' };
    return { ok: true, cost: cost };
  }
  /** 移動ポイントを消費する。0になったら自動で行動フェーズへ。 */
  function spendMovePoints(state, cost) {
    var info = phaseInfo(state);
    if (info.mode !== 'phase') return { ok: true, stage: info.stage, moveLeft: info.moveLeft };
    if (info.stage !== 'move' || !(cost > 0) || cost > info.moveLeft) return { ok: false, stage: info.stage, moveLeft: info.moveLeft };
    state.phase.moveLeft -= cost;
    if (state.phase.moveLeft <= 0) { state.phase.moveLeft = 0; state.phase.stage = 'action'; }
    return { ok: true, stage: state.phase.stage, moveLeft: state.phase.moveLeft };
  }
  /** 行動フェーズで行動できるか (攻撃・技能判定・状態付与)。actorId 指定時は行動中本人かも見る。 */
  function phaseActionCheck(state, actorId) {
    var info = phaseInfo(state);
    if (info.mode !== 'phase') return { ok: true };
    if (actorId && actorId !== info.actorId) return { ok: false, reason: 'not-current' };
    if (info.stage !== 'action') return { ok: false, reason: 'not-action-phase' };
    if (info.actionLeft <= 0) return { ok: false, reason: 'no-action-points' };
    return { ok: true };
  }
  /**
   * フェーズを進める。移動→行動、行動→次のキャラ (全員終わればラウンド更新)。
   * 戻り値 {stage, turn} turn は次のキャラへ進んだ場合の nextTurn 結果。
   */
  function advancePhase(state) {
    var info = phaseInfo(state);
    if (info.mode !== 'phase') return { stage: info.stage, turn: nextTurn(state) };
    // 行動者がHP0・除外などで行動不能なら、移動フェーズでも1回で次のキャラへ。
    if (!info.actor && countInTurn(state) > 0) {
      var skipped = nextTurn(state);
      return { stage: state.phase.stage, turn: skipped };
    }
    if (info.stage === 'move') {
      state.phase.stage = 'action';
      return { stage: 'action', turn: null };
    }
    var turn = nextTurn(state);
    return { stage: state.phase.stage, turn: turn };
  }
  /** 行動ポイントを1消費して次のキャラへ進む。 */
  function spendActionPoint(state) {
    var check = phaseActionCheck(state);
    if (!check.ok) return { ok: false, reason: check.reason, turn: null };
    if (!isPhaseMode(state)) return { ok: true, turn: null };
    state.phase.actionLeft -= 1;
    var turn = nextTurn(state);
    return { ok: true, turn: turn };
  }

  /** ラウンド更新で状態の残りラウンドを減らし、切れたものを返す [{pieceId,name}]。 */
  function tickStatuses(state) {
    var expired = [];
    state.pieces.forEach(function (p) {
      p.statuses = (p.statuses || []).filter(function (st) {
        if (st.rounds === null || st.rounds === undefined) return true;
        st.rounds -= 1;
        if (st.rounds <= 0) { expired.push({ pieceId: p.id, pieceName: p.name, name: st.name }); return false; }
        return true;
      });
    });
    return expired;
  }
  function beginRound(state) {
    state.round += 1;
    state.lastExpired = tickStatuses(state);
    state.pieces.forEach(function (p) { p.acted = false; });
    state.currentIndex = firstInTurnIndex(state);
    state.activePinned = false;
    resetPhase(state);
  }

  /**
   * 行動中の駒が抜けた (削除・除外) ときに、行動順の from 番目以降の順送り対象へ行動中を移す。
   * 戦闘中は末尾を越えたらラウンドを進める。開始前は、明示指定中なら次の駒 (末尾なら先頭へ戻る)、
   * それ以外は先頭へ。ラウンドを進めた場合は true。
   */
  function passTurnFrom(state, from) {
    if (!isBattleStarted(state)) {
      var nextIdx = state.activePinned ? findInTurnIndex(state, from, true) : -1;
      if (state.activePinned && nextIdx < 0) state.activePinned = false;
      state.currentIndex = nextIdx >= 0 ? nextIdx : firstInTurnIndex(state);
      syncPhaseActor(state, false);
      return false;
    }
    var idx = findInTurnIndex(state, from, false);
    if (idx >= 0) {
      state.currentIndex = idx;
      syncPhaseActor(state, false);
      return false;
    }
    if (findInTurnIndex(state, 0, false) < 0) {
      state.currentIndex = 0;
      syncPhaseActor(state, false);
      return false;
    }
    beginRound(state);
    return true;
  }

  /** 行動順を DEX 降順に並べ直す (同値は現在の並び順を維持)。並びが変わらなければ状態に一切触れない。 */
  function sortOrderByDex(state) {
    var cur = currentId(state);
    var inOrder = state.order.map(function (id) { return getPiece(state, id); }).filter(Boolean);
    var sorted = stableSortByDex(inOrder).map(function (p) { return p.id; });
    if (sorted.join('\n') !== state.order.join('\n')) {
      state.order = sorted;
      restoreCurrent(state, cur);
    }
    return state.order.slice();
  }

  function addPiece(state, partial) {
    var data = Object.assign({}, partial || {});
    if (data.x === undefined || data.y === undefined) {
      var free = findFreeCell(state);
      data.x = free.x;
      data.y = free.y;
    }
    var piece = createPiece(data, state.board);
    while (getPiece(state, piece.id)) piece.id = genId();
    state.pieces.push(piece);

    // DEX 降順の位置へ挿入 (同値は後ろ)
    var insertAt = state.order.length;
    for (var i = 0; i < state.order.length; i++) {
      var other = getPiece(state, state.order[i]);
      if (other && other.dex < piece.dex) { insertAt = i; break; }
    }
    var cur = currentId(state);
    state.order.splice(insertAt, 0, piece.id);
    restoreCurrent(state, cur);
    return piece;
  }

  /** 駒を削除する。行動中の駒なら行動順の次の駒へ送る (末尾ならラウンドを進める)。 */
  function removePiece(state, id) {
    var idx = state.pieces.findIndex(function (p) { return p.id === id; });
    if (idx < 0) return null;
    var wasCurrent = currentId(state) === id;
    var removed = state.pieces.splice(idx, 1)[0];
    var oIdx = state.order.indexOf(id);
    if (oIdx >= 0) {
      state.order.splice(oIdx, 1);
      if (wasCurrent) {
        passTurnFrom(state, oIdx);
      } else {
        if (oIdx < state.currentIndex) state.currentIndex -= 1;
        if (state.currentIndex >= state.order.length) state.currentIndex = 0;
        if (!keepsCurrent(state)) state.currentIndex = firstInTurnIndex(state);
      }
    }
    return removed;
  }

  /**
   * 駒を除外する。盤面・行動順の位置は残したまま順送りの対象外にする (includePiece で復帰)。
   * 行動中の駒なら次の駒へ送る。除外できなければ null、できれば {piece, newRound, round}。
   */
  function excludePiece(state, id) {
    var p = getPiece(state, id);
    if (!p || p.excluded) return null;
    var wasCurrent = currentId(state) === id;
    p.excluded = true;
    var newRound = false;
    if (wasCurrent) newRound = passTurnFrom(state, state.order.indexOf(id) + 1);
    else if (!keepsCurrent(state)) state.currentIndex = firstInTurnIndex(state);
    return { piece: p, newRound: newRound, round: state.round };
  }

  /** 除外中の駒を行動順の元の位置に戻す。行動中の駒は維持する (誰もいなければ復帰した駒が行動中)。 */
  function includePiece(state, id) {
    var p = getPiece(state, id);
    if (!p || !p.excluded) return null;
    var cur = currentId(state);
    p.excluded = false;
    restoreCurrent(state, cur);
    return p;
  }

  /** 行動順で 1 つ上 (delta=-1) / 下 (delta=1) と入れ替える。行動中の駒は維持する。 */
  function moveOrder(state, id, delta) {
    var i = state.order.indexOf(id);
    var j = i + delta;
    if (i < 0 || j < 0 || j >= state.order.length) return false;
    var cur = currentId(state);
    var tmp = state.order[i];
    state.order[i] = state.order[j];
    state.order[j] = tmp;
    restoreCurrent(state, cur);
    return true;
  }

  /** 現在の行動者を行動済みにして次へ送る (除外中の駒は飛ばす)。末尾ならラウンドを進める。 */
  function nextTurn(state) {
    if (!countInTurn(state)) return null;
    var from = currentActor(state);
    if (from) from.acted = true;
    var idx = findInTurnIndex(state, state.currentIndex + 1, false);
    var newRound = idx < 0;
    if (newRound) beginRound(state);
    else { state.currentIndex = idx; resetPhase(state); }
    return {
      fromId: from ? from.id : null,
      toId: state.order[state.currentIndex],
      newRound: newRound,
      round: state.round,
      expired: newRound ? (state.lastExpired || []) : []
    };
  }

  function startNewRound(state) {
    beginRound(state);
    return state.round;
  }
  /** 待機・遅延: 駒を行動順の末尾へ送る。行動中だったら次へ送る (行動済みにはしない)。 */
  function delayTurn(state, id) {
    var i = state.order.indexOf(id);
    if (i < 0 || !isInTurn(state, id)) return false;
    var wasCurrent = currentId(state) === id;
    state.order.splice(i, 1);
    state.order.push(id);
    if (wasCurrent) {
      var idx = findInTurnIndex(state, i, false);
      if (idx >= 0) state.currentIndex = idx;
      else if (state.order.length > 1) state.currentIndex = firstInTurnIndex(state);
      state.activePinned = true;
    } else {
      var cur = currentId(state);
      restoreCurrent(state, cur);
    }
    syncPhaseActor(state, false);
    return true;
  }

  /** KP が行動中を明示指定する。以後は開始前でも他の駒の追加・削除・除外・復帰・並べ替えで行動中を変えない。 */
  function setActive(state, id) {
    var idx = state.order.indexOf(id);
    if (idx < 0 || !isInTurn(state, id)) return false;
    state.currentIndex = idx;
    state.activePinned = true;
    resetPhase(state);
    return true;
  }

  function movePiece(state, id, x, y) {
    var p = getPiece(state, id);
    if (!p) return null;
    var nx = toInt(x, p.x, 0, Math.max(0, state.board.cols - (p.size || 1)));
    var ny = toInt(y, p.y, 0, Math.max(0, state.board.rows - (p.size || 1)));
    if (nx === p.x && ny === p.y) return null;
    var from = { x: p.x, y: p.y };
    p.x = nx;
    p.y = ny;
    return { from: from, to: { x: nx, y: ny } };
  }

  function resizeBoard(state, cols, rows, cellSize) {
    state.board.cols = toInt(cols, state.board.cols, LIMITS.minCols, LIMITS.maxCols);
    state.board.rows = toInt(rows, state.board.rows, LIMITS.minRows, LIMITS.maxRows);
    if (cellSize !== undefined) {
      state.board.cellSize = toInt(cellSize, state.board.cellSize, LIMITS.minCell, LIMITS.maxCell);
    }
    state.pieces.forEach(function (p) {
      p.x = Math.min(p.x, Math.max(0, state.board.cols - (p.size || 1)));
      p.y = Math.min(p.y, Math.max(0, state.board.rows - (p.size || 1)));
    });
    state.masks = normalizeCellList(state.masks, state.board);
    state.warnings = normalizeCellList(state.warnings, state.board);
    state.walls = normalizeCellList(state.walls || [], state.board);
  }

  function setCellFlag(list, x, y, on) {
    var k = cellKey(x, y);
    var i = list.indexOf(k);
    if (on && i < 0) { list.push(k); return true; }
    if (!on && i >= 0) { list.splice(i, 1); return true; }
    return false;
  }

  function hasCell(list, x, y) {
    return list.indexOf(cellKey(x, y)) >= 0;
  }

  function distance(dx, dy, metric) {
    dx = Math.abs(dx);
    dy = Math.abs(dy);
    if (metric === 'manhattan') return dx + dy;
    if (metric === 'euclid') return Math.sqrt(dx * dx + dy * dy);
    return Math.max(dx, dy);
  }

  /** 中心マスから半径 radius マス以内のマス一覧 (盤面外は除外)。euclid は半マス分の余裕を持たせた円。 */
  function cellsInRange(cx, cy, radius, cols, rows, metric) {
    var out = [];
    var r = Math.max(0, radius | 0);
    var limit = metric === 'euclid' ? r + 0.5 : r;
    for (var y = Math.max(0, cy - r); y <= Math.min(rows - 1, cy + r); y++) {
      for (var x = Math.max(0, cx - r); x <= Math.min(cols - 1, cx + r); x++) {
        if (distance(x - cx, y - cy, metric) <= limit) out.push({ x: x, y: y });
      }
    }
    return out;
  }

  function normalizeDiceExpr(expr) {
    return toStr(expr, 200)
      .replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/[ＤｄD]/g, 'D')
      .replace(/[＋]/g, '+')
      .replace(/[－−ー‐]/g, '-')
      .replace(/\s+/g, '')
      .toUpperCase();
  }

  /** "1D6+2", "2D6", "D100", "1D3+1D4-1" 形式を項の配列に分解する。不正な式は Error。 */
  function parseDice(expr) {
    var s = normalizeDiceExpr(expr);
    if (!s) throw new Error('ダイス式を入力してください');
    var terms = [];
    var re = /([+-]?)(?:(\d*)D(\d+)|(\d+))/y;
    var pos = 0;
    while (pos < s.length) {
      re.lastIndex = pos;
      var m = re.exec(s);
      if (!m || (pos > 0 && !m[1])) throw new Error('ダイス式を解釈できません: ' + s);
      var sign = m[1] === '-' ? -1 : 1;
      if (m[3] !== undefined) {
        var count = m[2] === '' ? 1 : parseInt(m[2], 10);
        var sides = parseInt(m[3], 10);
        if (count < 1 || count > LIMITS.maxDiceCount) throw new Error('ダイス個数は1〜' + LIMITS.maxDiceCount + 'で指定してください');
        if (sides < 1 || sides > LIMITS.maxDiceSides) throw new Error('ダイス面数は1〜' + LIMITS.maxDiceSides + 'で指定してください');
        terms.push({ sign: sign, count: count, sides: sides });
      } else {
        var value = parseInt(m[4], 10);
        if (value > LIMITS.maxDiceConst) throw new Error('定数が大きすぎます');
        terms.push({ sign: sign, value: value });
      }
      if (terms.length > LIMITS.maxDiceTerms) throw new Error('項が多すぎます');
      pos = re.lastIndex;
    }
    if (!terms.some(function (t) { return t.sides; })) throw new Error('ダイス (例: 1D6) を含めてください');
    return terms;
  }

  function termText(t) {
    return t.sides ? t.count + 'D' + t.sides : String(t.value);
  }

  /** ダイスを振る。rng は [0,1) を返す関数 (テスト時に差し替え可能)。 */
  function rollDice(expr, rng) {
    var random = typeof rng === 'function' ? rng : Math.random;
    var terms = parseDice(expr);
    var total = 0;
    var parts = [];
    var exprParts = [];
    var rolls = [];
    terms.forEach(function (t, i) {
      var op = t.sign < 0 ? '-' : (i > 0 ? '+' : '');
      exprParts.push(op + termText(t));
      if (t.sides) {
        var r = [];
        for (var k = 0; k < t.count; k++) {
          var v = Math.floor(random() * t.sides) + 1;
          if (v > t.sides) v = t.sides;
          r.push(v);
        }
        var sum = r.reduce(function (a, b) { return a + b; }, 0);
        total += t.sign * sum;
        rolls.push(r);
        parts.push(op + '[' + r.join(',') + ']');
      } else {
        total += t.sign * t.value;
        parts.push(op + t.value);
      }
    });
    var normalized = exprParts.join('');
    return {
      expr: normalized,
      total: total,
      rolls: rolls,
      detail: normalized + ' → ' + parts.join('') + ' = ' + total
    };
  }

  /** CoC7版 1d100判定。bonus>0 ボーナス、<0 ペナルティ (十の位ダイス追加)。 */
  function rollSkillCheck(skill, bonus, rng) {
    var random = typeof rng === 'function' ? rng : Math.random;
    var sk = toInt(skill, 0, 0, 999);
    var bp = toInt(bonus, 0, -2, 2);
    var units = Math.floor(random() * 10);
    var tensCount = 1 + Math.abs(bp);
    var tens = [];
    for (var i = 0; i < tensCount; i++) tens.push(Math.floor(random() * 10));
    var chosen = bp > 0 ? Math.min.apply(null, tens) : (bp < 0 ? Math.max.apply(null, tens) : tens[0]);
    var value = (chosen === 0 && units === 0) ? 100 : chosen * 10 + units;
    var level, label;
    if (value === 1) { level = 'critical'; label = 'クリティカル'; }
    else if (value === 100 || (sk < 50 && value >= 96)) { level = 'fumble'; label = 'ファンブル'; }
    else if (value <= Math.floor(sk / 5)) { level = 'extreme'; label = 'イクストリーム成功'; }
    else if (value <= Math.floor(sk / 2)) { level = 'hard'; label = 'ハード成功'; }
    else if (value <= sk) { level = 'regular'; label = 'レギュラー成功'; }
    else { level = 'fail'; label = '失敗'; }
    return { skill: sk, bonus: bp, units: units, tens: tens, value: value, level: level, label: label,
      success: ['critical','extreme','hard','regular'].indexOf(level) >= 0 };
  }

  // ---------- いあキャラ (ココフォリア駒出力) の取り込み ----------

  var CCFOLIA_MAX_INPUT = 2000000;
  var CCFOLIA_MAX_CHARS = 100;

  /** 数値または数値文字列 ("40", " 11 ") を数値にする。解釈できなければ null。 */
  function toNumOrNull(value) {
    if (typeof value === 'number') return isFinite(value) ? value : null;
    if (typeof value !== 'string' || !/^\s*[+-]?\d+(\.\d+)?\s*$/.test(value)) return null;
    return parseFloat(value);
  }

  function findByLabel(list, labels) {
    if (!Array.isArray(list)) return null;
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (!e || typeof e !== 'object' || typeof e.label !== 'string') continue;
      if (labels.indexOf(e.label.trim().toUpperCase()) >= 0) return e;
    }
    return null;
  }

  /** status の要素 {label, value, max} を {cur, max} にする。値が無ければ null (既定値に任せる)。 */
  function ccfoliaStat(status, labels) {
    var e = findByLabel(status, labels);
    if (!e) return null;
    var cur = toNumOrNull(e.value);
    var max = toNumOrNull(e.max);
    if (cur === null && max === null) return null;
    if (max === null) max = cur;
    if (cur === null) cur = max;
    return { cur: cur, max: max };
  }

  function buildCcfoliaMemo(data) {
    var head = [];
    if (typeof data.externalUrl === 'string' && data.externalUrl.trim()) {
      head.push('いあキャラ: ' + toStr(data.externalUrl.trim(), 500));
    }
    var luck = ccfoliaStat(data.status, ['幸運', 'LUCK']);
    if (luck) head.push('幸運: ' + luck.cur + '/' + luck.max);
    if (Array.isArray(data.params)) {
      var params = data.params
        .filter(function (p) { return p && typeof p === 'object' && typeof p.label === 'string' && p.label.trim(); })
        .map(function (p) { return toStr(p.label.trim(), 20) + ' ' + toStr(p.value, 20); });
      if (params.length) head.push(params.join(' / '));
    }
    var memo = toStr(head.join('\n'), LIMITS.maxMemo);
    var commands = typeof data.commands === 'string' ? data.commands.replace(/\r\n?/g, '\n').trim() : '';
    if (commands) {
      var prefix = (memo ? '\n' : '') + '--- チャットパレット ---\n';
      var room = LIMITS.maxMemo - memo.length - prefix.length;
      if (room > 0) memo += prefix + commands.slice(0, room);
    }
    return memo;
  }

  function parseCcfoliaCharacter(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('キャラクターデータの形式が正しくありません');
    }
    var data;
    if (item.kind !== undefined) {
      if (item.kind !== 'character') {
        throw new Error('kind が "character" ではありません（' + toStr(item.kind, 30) + '）。いあキャラのココフォリア出力（キャラクター駒）を貼り付けてください');
      }
      data = item.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('キャラクターデータ（data）がありません');
      }
    } else {
      data = item.data && typeof item.data === 'object' && !Array.isArray(item.data) ? item.data : item;
    }
    var name = typeof data.name === 'string' || typeof data.name === 'number' ? String(data.name).trim() : '';
    if (!name) throw new Error('キャラクター名（name）がありません');

    var dex = toNumOrNull(data.initiative);
    if (dex === null) {
      var dexParam = findByLabel(data.params, ['DEX']);
      dex = dexParam ? toNumOrNull(dexParam.value) : null;
    }

    var partial = {
      name: name,
      dex: dex === null ? 50 : dex,
      image: sanitizeImage(data.iconUrl),
      memo: buildCcfoliaMemo(data)
    };
    var stats = { hp: ['HP'], mp: ['MP'], san: ['SAN'] };
    Object.keys(stats).forEach(function (key) {
      var s = ccfoliaStat(data.status, stats[key]);
      if (s) partial[key] = s;
    });
    return partial;
  }

  /**
   * いあキャラのココフォリア出力 ({kind:"character", data:{...}}) を駒の partial 配列に変換する。
   * input は JSON 文字列・オブジェクト・配列 (複数キャラ) を受け付ける。1件でも不正なら全体を Error にする。
   * faction は含めない (呼び出し側で付与する)。
   */
  function parseCcfoliaCharacters(input) {
    var value = input;
    if (typeof value === 'string') {
      var text = value.trim();
      if (!text) throw new Error('取り込むJSONを貼り付けてください');
      if (text.length > CCFOLIA_MAX_INPUT) throw new Error('JSONが大きすぎます');
      try {
        value = JSON.parse(text);
      } catch (e) {
        throw new Error('JSONとして読み取れません。いあキャラのココフォリア出力をそのまま貼り付けてください');
      }
    }
    var list = Array.isArray(value) ? value : [value];
    if (!list.length) throw new Error('キャラクターが含まれていません');
    if (list.length > CCFOLIA_MAX_CHARS) throw new Error('一度に取り込めるのは' + CCFOLIA_MAX_CHARS + '件までです');
    return list.map(function (item, i) {
      try {
        return parseCcfoliaCharacter(item);
      } catch (e) {
        throw new Error(list.length > 1 ? (i + 1) + '件目: ' + e.message : e.message);
      }
    });
  }

  /** 同名駒へ取り込み内容を上書きする (位置・状態・除外は維持)。 */
  function mergeImportedPiece(piece, partial, faction) {
    var fresh = createPiece(Object.assign({}, partial, { faction: faction || piece.faction }));
    piece.name = fresh.name; piece.faction = fresh.faction; piece.dex = fresh.dex;
    piece.hp = fresh.hp; piece.mp = fresh.mp; piece.san = fresh.san;
    piece.memo = fresh.memo; if (fresh.image) piece.image = fresh.image;
    return piece;
  }

  function addLog(state, type, text, now) {
    state.log.push({
      t: typeof now === 'number' ? now : Date.now(),
      type: type || 'info',
      text: toStr(text, 500)
    });
    if (state.log.length > LIMITS.maxLog) state.log.splice(0, state.log.length - LIMITS.maxLog);
  }

  /** 直前操作の取り消し／やり直し用スナップショット履歴 (JSON 文字列で保持)。 */
  function History(limit) {
    this.limit = limit || 30;
    this.stack = [];
    this.future = [];
  }
  History.prototype.push = function (snapshot) {
    this.stack.push(snapshot);
    if (this.stack.length > this.limit) this.stack.shift();
    this.future = [];
  };
  History.prototype.pop = function () {
    return this.stack.length ? this.stack.pop() : null;
  };
  /** 現在状態をやり直し用に退避して、直前のスナップショットを返す。無ければ null。 */
  History.prototype.undo = function (current) {
    if (!this.stack.length) return null;
    this.future.push(current);
    if (this.future.length > this.limit) this.future.shift();
    return this.stack.pop();
  };
  /** 現在状態を取り消し用に退避して、やり直し先のスナップショットを返す。無ければ null。 */
  History.prototype.redo = function (current) {
    if (!this.future.length) return null;
    this.stack.push(current);
    if (this.stack.length > this.limit) this.stack.shift();
    return this.future.pop();
  };
  History.prototype.canUndo = function () {
    return this.stack.length > 0;
  };
  History.prototype.canRedo = function () {
    return this.future.length > 0;
  };
  History.prototype.clear = function () {
    this.stack = [];
    this.future = [];
  };

  /** PL表示で秘匿する駒か (隠蔽・除外中・マスク下)。名前・位置・数値のいずれも出さない。 */
  function isSecretFromPL(state, p) {
    return !!p && (p.hidden === true || p.excluded === true || pieceCells(p).some(function (c) { return hasCell(state.masks, c.x, c.y); }));
  }

  /** PL表示用の名前。秘匿駒は「？？？」、駒なしは「―」。 */
  function plVisibleName(state, p) {
    if (!p) return '―';
    return isSecretFromPL(state, p) ? '？？？' : p.name;
  }

  /** 斜め1マス扱い (チェビシェフ距離) で移動範囲内か。 */
  function isMoveWithinRadius(from, to, radius) {
    return Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)) <= radius;
  }


  // ---------- PLロック ----------
  // 静的サイトのため完全な秘匿はできない。目的は「うっかり・好奇心でKP表示に戻せない」こと。
  // リンクには解除コードそのものではなく照合用のハッシュ値だけを含める。

  /** 解除コードの照合用ハッシュ (cyrb53 x2)。コード自体は保存・送信しない。 */
  function hashUnlockCode(code) {
    var str = 'trpg-battle-pl-lock:' + String(code == null ? '' : code);
    function cyrb(seed) {
      var h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
      for (var i = 0; i < str.length; i++) {
        var ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
    }
    return cyrb(0) + cyrb(0x9e3779b9);
  }

  function isLockToken(v) {
    return typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
  }

  /** 入力コードが照合値と一致するか。 */
  function verifyUnlockCode(code, token) {
    return isLockToken(token) && typeof code === 'string' && code.length > 0 &&
      hashUnlockCode(code) === token;
  }

  /** URLクエリ (?view=pl&lock=xxxx) からPLロック指定を読む。 */
  function parsePlLock(search) {
    var params;
    try { params = new URLSearchParams(String(search || '')); } catch (e) { return { view: null, token: null }; }
    var view = params.get('view');
    var token = params.get('lock');
    return {
      view: view === 'pl' ? 'PL' : (view === 'kp' ? 'KP' : null),
      token: isLockToken(token) ? token : null
    };
  }

  /** KPが配るPL用リンクを作る。既存クエリは落とし、コードは含めない。 */
  function buildPlLink(baseUrl, code) {
    var base = String(baseUrl || '').split('#')[0].split('?')[0];
    return base + '?view=pl&lock=' + hashUnlockCode(code);
  }

  /**
   * 起動時の表示を決める。
   * URLのロック指定、または前回ロック中 (storedToken) ならPL固定。
   * ロックなしの通常URLは保存済み表示モード (既定KP) で自由に切り替えできる。
   */
  function decideInitialView(opts) {
    var o = opts || {};
    var parsed = parsePlLock(o.search);
    var token = parsed.token || (isLockToken(o.storedToken) ? o.storedToken : null);
    if (token) return { viewMode: 'PL', plLocked: true, lockToken: token };
    if (parsed.view) return { viewMode: parsed.view, plLocked: false, lockToken: null };
    return { viewMode: o.storedViewMode === 'PL' ? 'PL' : 'KP', plLocked: false, lockToken: null };
  }

  /**
   * 世代バックアップ一覧 ([{t, json}], 古い順) に新しい世代を加えた一覧を返す。
   * 直近世代と同一内容なら加えず、limit 世代を超えた分は古い順に落とす。
   */
  function pushBackup(list, entry, limit) {
    var out = (Array.isArray(list) ? list : []).filter(function (e) {
      return e && typeof e.json === 'string' && typeof e.t === 'number';
    });
    if (!entry || typeof entry.json !== 'string') return out;
    if (out.length && out[out.length - 1].json === entry.json) return out;
    out.push({ t: typeof entry.t === 'number' ? entry.t : Date.now(), json: entry.json });
    var max = limit || 5;
    if (out.length > max) out = out.slice(out.length - max);
    return out;
  }

  // ---------- アニメーション用差分 ----------

  /** 移動スライドの所要時間 (ms)。距離に応じて伸び、上限で止まる。移動なしは0。 */
  function slideDurationMs(from, to) {
    if (!from || !to) return 0;
    var dist = Math.hypot(to.x - from.x, to.y - from.y);
    if (!dist) return 0;
    return Math.min(650, Math.round(220 + dist * 90));
  }

  /** アニメーション設定の実効値。未設定 (null) なら reduced-motion を尊重する。 */
  function animationsEnabled(setting, prefersReducedMotion) {
    if (setting === true) return true;
    if (setting === false) return false;
    return !prefersReducedMotion;
  }

  /**
   * 更新前後の見た目スナップショットを比べて、アニメーションすべき変化を返す。
   * スナップショット形式: { pieces: [{id,x,y,faction,secret,hp:{cur},mp:{cur},san:{cur}}], round, currentId }
   * secret は「PLに秘匿か」で、PL表示で演出を出すかどうかの判定に使う (位置・数値の漏洩防止)。
   */
  function diffForAnimation(prev, next) {
    var out = { moves: [], statChanges: [], added: [], removed: [],
      roundChanged: false, currentChanged: false, round: null, currentId: null };
    if (!prev || !next) return out;
    var prevById = {};
    (prev.pieces || []).forEach(function (p) { prevById[p.id] = p; });
    var nextIds = {};
    (next.pieces || []).forEach(function (p) {
      nextIds[p.id] = true;
      var before = prevById[p.id];
      if (!before) { out.added.push({ id: p.id, secret: !!p.secret }); return; }
      if (before.x !== p.x || before.y !== p.y) {
        out.moves.push({ id: p.id, from: { x: before.x, y: before.y }, to: { x: p.x, y: p.y },
          secretBefore: !!before.secret, secretAfter: !!p.secret });
      }
      ['hp', 'mp', 'san'].forEach(function (k) {
        var a = before[k] && before[k].cur;
        var b = p[k] && p[k].cur;
        if (typeof a === 'number' && typeof b === 'number' && a !== b) {
          out.statChanges.push({ id: p.id, stat: k, delta: b - a, faction: p.faction,
            secretBefore: !!before.secret, secretAfter: !!p.secret });
        }
      });
    });
    (prev.pieces || []).forEach(function (p) {
      if (!nextIds[p.id]) out.removed.push({ id: p.id, secret: !!p.secret });
    });
    out.roundChanged = prev.round !== next.round;
    out.round = next.round;
    out.currentChanged = prev.currentId !== next.currentId;
    out.currentId = next.currentId;
    return out;
  }


  /** 初見向けサンプル戦闘 (探索者3・敵3、壁・マスク・予告・状態異常の例入り)。 */
  function createSampleState() {
    var st = createDefaultState();
    st.board = { cols: 12, rows: 10, cellSize: 56, background: '', bgScale: 100, bgX: 0, bgY: 0 };
    st.walls = ['5,2', '5,3', '5,4', '5,6', '5,7'];
    st.masks = ['9,0', '10,0', '11,0', '9,1', '10,1', '11,1'];
    st.warnings = ['7,4', '7,5', '8,4', '8,5'];
    addPiece(st, { name: '探索者A', faction: 'PC', dex: 70, x: 1, y: 4, hp: { cur: 12, max: 12 }, mp: { cur: 10, max: 10 }, san: { cur: 55, max: 60 }, memo: 'サンプル: 駒を選ぶと移動範囲が光ります' });
    addPiece(st, { name: '探索者B', faction: 'PC', dex: 60, x: 1, y: 6, hp: { cur: 10, max: 11 }, mp: { cur: 12, max: 12 }, san: { cur: 48, max: 55 }, statuses: [{ name: '毒', rounds: 2 }] });
    addPiece(st, { name: '案内人', faction: 'NPC', dex: 55, x: 2, y: 5, hp: { cur: 9, max: 9 }, mp: { cur: 8, max: 8 }, san: { cur: 40, max: 50 } });
    addPiece(st, { name: '狂信者', faction: '敵', dex: 65, x: 8, y: 4, hp: { cur: 10, max: 10 }, mp: { cur: 6, max: 6 }, san: { cur: 0, max: 40 } });
    addPiece(st, { name: '深きもの', faction: '敵', dex: 50, x: 9, y: 6, size: 2, hp: { cur: 18, max: 18 }, mp: { cur: 5, max: 5 }, san: { cur: 0, max: 30 } });
    addPiece(st, { name: '待ち伏せ', faction: '敵', dex: 45, x: 10, y: 1, hidden: true, hp: { cur: 8, max: 8 }, mp: { cur: 4, max: 4 }, san: { cur: 0, max: 30 }, memo: '隠蔽の例: PL表示では見えません' });
    st.currentIndex = firstInTurnIndex(st);
    resetPhase(st);
    addLog(st, 'info', 'サンプル戦闘を読み込みました（壁・マスク・予告範囲・毒2R・隠蔽の例入り）');
    return st;
  }

  /**
   * キーボードショートカットの判定 (純粋関数)。
   * ev: {key, ctrlKey, metaKey, altKey, shiftKey, repeat}
   * ctx: {isPL, isTyping, hasSelection, attackMode}
   * 戻り値: 'next'|'attack'|'cancel'|'undo'|'redo'|'move:dx,dy'|null
   * 入力欄フォーカス中・PL表示では操作系を返さない (Escの中止のみ可)。
   */
  function shortcutAction(ev, ctx) {
    if (!ev || !ctx) return null;
    var key = typeof ev.key === 'string' ? ev.key : '';
    if (key === 'Escape') return (ctx.attackMode || ctx.hasSelection) ? 'cancel' : null;
    if (ctx.isPL || ctx.isTyping || ev.altKey) return null;
    var lower = key.toLowerCase();
    if (ev.ctrlKey || ev.metaKey) {
      if (lower === 'z' && !ev.shiftKey) return 'undo';
      if ((lower === 'z' && ev.shiftKey) || lower === 'y') return 'redo';
      return null;
    }
    if (ev.repeat && (key === ' ' || key === 'Enter')) return null;
    if (key === ' ' || key === 'Enter') return 'next';
    if (lower === 'a') return ctx.hasSelection ? 'attack' : null;
    var arrows = { ArrowUp: 'move:0,-1', ArrowDown: 'move:0,1', ArrowLeft: 'move:-1,0', ArrowRight: 'move:1,0' };
    if (arrows[key]) return ctx.hasSelection ? arrows[key] : null;
    return null;
  }

  /** HP/MP/SANのクイック増減。変化したら {old, value}、しなければ null。 */
  function adjustStat(piece, key, delta) {
    if (!piece || ['hp', 'mp', 'san'].indexOf(key) < 0) return null;
    var old = piece[key].cur;
    var v = toInt(old + toInt(delta, 0, -9999, 9999), old, LIMITS.minStat, LIMITS.maxStat);
    if (v === old) return null;
    piece[key].cur = v;
    return { old: old, value: v };
  }


  // ---------- PL同期 (GAS経由ポーリング) ----------
  // KPが操作のたびに「PLに見せていいデータだけ」を送り、PL端末が数秒ごとに取得する。
  // 秘匿駒 (隠蔽・除外中・マスク下) の名前・位置・数値・メモは同期データに一切含めない。
  // 行動順にいる秘匿駒は、順番とフェーズ表示のためだけの匿名プレースホルダに置き換える。

  var SYNC_FORMAT = 'trpg-battle-pl-sync';
  var SYNC_POLL_MS = 3000;
  // PL側: 更新が無いまま開きっぱなしでも中継先を叩き続けないための段階。
  // 5分更新なしで15秒間隔、15分で60秒間隔、30分で自動停止 (再接続ボタン表示)。
  var SYNC_IDLE_SLOW_MS = 5 * 60 * 1000;
  var SYNC_IDLE_SLOWER_MS = 15 * 60 * 1000;
  var SYNC_IDLE_STOP_MS = 30 * 60 * 1000;
  var SYNC_FETCH_TIMEOUT_MS = 10000;
  // GAS側の保存上限 (20チャンク×45000文字) に余裕を持たせた送信上限。
  var SYNC_MAX_PAYLOAD_CHARS = 880000;
  var IMPORT_MAX_BYTES = 5000000;
  var IMPORT_MAX_PIECES = 200;
  // 中継用GASはデプロイ済みで固定。KP/PLがURLを入力する必要はない
  // (再設置した場合は「詳細設定」で上書きできる)。
  var DEFAULT_GAS_URL = 'https://script.google.com/macros/s/AKfycbw3b0cjakyvCOQzmJGmRQxQvIeuJ-IioQWx-3Sgrs1imCdm5tC99V2DfskOoqDRsWQtTw/exec';

  function isValidRoomCode(v) {
    return typeof v === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(v);
  }

  /** 部屋コード生成 (英数字8文字)。rand はテスト用の差し替え口。 */
  function genRoomCode(rand) {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    var r = typeof rand === 'function' ? rand : Math.random;
    var out = '';
    for (var i = 0; i < 8; i++) out += chars[Math.floor(r() * chars.length) % chars.length];
    return out;
  }

  /** GASウェブアプリURLとして妥当か (script.google.com の /exec のみ)。 */
  function isValidGasUrl(v) {
    return typeof v === 'string' &&
      /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(v.trim());
  }

  /**
   * URLクエリから同期指定 (?room=xxxx) を読む。GAS URLは固定が既定で、
   * 旧リンク互換のため gas= が正しく入っていればそちらを使う。
   * 部屋コードが不正なら room は null (同期しない)。
   */
  function parseSyncParams(search) {
    var params;
    try { params = new URLSearchParams(String(search || '')); } catch (e) {
      return { room: null, gas: DEFAULT_GAS_URL, roomInvalid: false };
    }
    var room = params.get('room');
    var gas = params.get('gas');
    return {
      room: isValidRoomCode(room) ? room : null,
      gas: isValidGasUrl(gas) ? gas.trim() : DEFAULT_GAS_URL,
      // room= が付いているのに不正 (空・短すぎ・使えない文字) なら壊れたリンク。
      // room 自体が無いリンクは従来のPLロック専用リンクなので不正扱いしない。
      roomInvalid: params.has('room') && !isValidRoomCode(room)
    };
  }

  /** 同期送信の再試行までの待ち時間 (ms)。失敗が続くほど間隔を空ける。 */
  function syncRetryDelayMs(failures) {
    var n = typeof failures === 'number' && failures > 0 ? Math.floor(failures) : 1;
    return Math.min(30000, 2000 * Math.pow(2, n - 1));
  }

  /**
   * PL側ポーリング間隔。最後に盤面が更新されてからの経過 (idleMs) で決める。
   * SYNC_IDLE_STOP_MS 以上更新がなければ null = 自動停止 (無限同期しない)。
   */
  function syncPollDelayMs(idleMs) {
    var idle = typeof idleMs === 'number' && idleMs > 0 ? idleMs : 0;
    if (idle >= SYNC_IDLE_STOP_MS) return null;
    if (idle >= SYNC_IDLE_SLOWER_MS) return 60000;
    if (idle >= SYNC_IDLE_SLOW_MS) return 15000;
    return SYNC_POLL_MS;
  }

  /** 同期ペイロードの大きさ (文字数)。上限判定用。 */
  function syncPayloadChars(payload) {
    try { return JSON.stringify(payload).length; } catch (e) { return Infinity; }
  }

  /** JSON読み込みの上限チェック。問題なければ null、あれば平易な理由文を返す。 */
  function importLimitError(byteSize, pieceCount) {
    if (typeof byteSize === 'number' && byteSize > IMPORT_MAX_BYTES) {
      return 'ファイルが大きすぎます（上限 ' + Math.round(IMPORT_MAX_BYTES / 1000000) + 'MB）。読み込みを中止しました。';
    }
    if (typeof pieceCount === 'number' && pieceCount > IMPORT_MAX_PIECES) {
      return '駒が多すぎます（上限 ' + IMPORT_MAX_PIECES + '体）。読み込みを中止しました。';
    }
    return null;
  }

  /** KPが配るPL同期リンク (PLロック＋部屋コード)。GAS URLは固定なので含めない
      (上書きした中継先のときだけ gas= を付ける)。解除コード自体は含めない。 */
  function buildPlSyncLink(baseUrl, opts) {
    var o = opts || {};
    var base = String(baseUrl || '').split('#')[0].split('?')[0];
    var q = ['view=pl'];
    if (o.code) q.push('lock=' + hashUnlockCode(o.code));
    else if (isLockToken(o.lockToken)) q.push('lock=' + o.lockToken);
    if (isValidRoomCode(o.room)) q.push('room=' + encodeURIComponent(o.room));
    if (isValidGasUrl(o.gas) && o.gas.trim() !== DEFAULT_GAS_URL) q.push('gas=' + encodeURIComponent(o.gas.trim()));
    return base + '?' + q.join('&');
  }

  /**
   * PLへ送ってよい状態だけを抜き出したコピーを作る。
   * - 公開駒: 位置・HP/MP/SAN・状態・画像など表示に必要なものだけ (メモは送らない)
   * - 秘匿駒: 名前・位置・数値は送らず、行動順にいる分だけ匿名プレースホルダ
   *   (名前「？？？」・隠蔽フラグ付きで盤面にも行動順にも出ない) に置き換える
   * - ログは送らない (秘匿情報が混ざるため)
   */
  function buildPlSyncState(state) {
    var st = normalizeState(JSON.parse(JSON.stringify(state)));
    var idMap = {};
    var pieces = [];
    var secretCount = 0;
    st.order.forEach(function (id) {
      var p = getPiece(st, id);
      if (!p) return;
      if (isSecretFromPL(st, p)) {
        if (p.excluded) return; // 除外中は順送りにも出ないので丸ごと省く
        var phId = '__secret_' + (secretCount++);
        idMap[p.id] = phId;
        pieces.push({
          id: phId, name: '？？？', faction: 'その他', dex: 0,
          hp: { cur: 1, max: 1 }, mp: { cur: 0, max: 0 }, san: { cur: 0, max: 0 },
          memo: '', image: '', x: 0, y: 0, hidden: true, casting: false,
          acted: p.acted, excluded: false, mov: null, size: 1, facing: 0, statuses: []
        });
        return;
      }
      idMap[p.id] = p.id;
      // PC以外の数値 (HP/MP/SAN/DEX) は送信時点で伏せる。画面表示の隠しに頼らない。
      // HP0で倒れていることだけは盤面で分かる情報なので残す (cur 0 / max 1)。
      var isPC = p.faction === 'PC';
      var maskedHp = p.hp.max > 0 && p.hp.cur <= 0 ? { cur: 0, max: 1 } : { cur: 1, max: 1 };
      pieces.push({
        id: p.id, name: p.name, faction: p.faction, dex: isPC ? p.dex : 0,
        hp: isPC ? { cur: p.hp.cur, max: p.hp.max } : maskedHp,
        mp: isPC ? { cur: p.mp.cur, max: p.mp.max } : { cur: 0, max: 0 },
        san: isPC ? { cur: p.san.cur, max: p.san.max } : { cur: 0, max: 0 },
        memo: '', image: p.image, x: p.x, y: p.y, hidden: false, casting: p.casting,
        acted: p.acted, excluded: false, mov: p.mov, size: p.size, facing: p.facing,
        statuses: (p.statuses || []).map(function (s) { return { name: s.name, rounds: s.rounds }; })
      });
    });
    var order = st.order.map(function (id) { return idMap[id]; }).filter(Boolean);
    var cur = currentActor(st);
    var currentIndex = cur && idMap[cur.id] ? order.indexOf(idMap[cur.id]) : 0;
    var phase = normalizePhase(st.phase);
    phase.actorId = cur && idMap[cur.id] ? idMap[cur.id] : null;
    // 背景画像の埋め込みデータ (dataURL) は大きいので同期には含めない。
    // URL指定の背景はそのまま送る (PL側でも同じ画像が見える)。
    var board = Object.assign({}, st.board);
    if (typeof board.background === 'string' && board.background.indexOf('data:') === 0) {
      board.background = '';
    }
    return {
      version: STATE_VERSION,
      board: board,
      pieces: pieces,
      order: order,
      currentIndex: Math.max(0, currentIndex),
      activePinned: true,
      round: st.round,
      masks: st.masks.slice(),
      warnings: st.warnings.slice(),
      walls: (st.walls || []).slice(),
      downSkip: st.downSkip,
      phase: phase,
      range: { show: false, radius: 3, metric: 'chebyshev' },
      log: []
    };
  }

  /**
   * 同期ペイロードを作る。attack は攻撃演出 {fromId,toId,damage}。
   * どちらかが秘匿駒なら演出ごと落とす (位置・存在が漏れるため)。
   */
  function buildSyncPayload(state, opts) {
    var o = opts || {};
    var attack = null;
    if (o.attack && o.attack.fromId && o.attack.toId) {
      var from = getPiece(state, o.attack.fromId);
      var to = getPiece(state, o.attack.toId);
      if (from && to && !isSecretFromPL(state, from) && !isSecretFromPL(state, to)) {
        attack = { fromId: from.id, toId: to.id, damage: toInt(o.attack.damage, 0, 0, LIMITS.maxStat) };
      }
    }
    return {
      format: SYNC_FORMAT,
      version: 1,
      session: 'live',
      sentAt: typeof o.sentAt === 'number' ? o.sentAt : Date.now(),
      state: buildPlSyncState(state),
      attack: attack
    };
  }

  /**
   * セッション終了ペイロード。盤面データは含めず、終了フラグだけを部屋に残す
   * (終了後も盤面・秘匿が中継先に残り続けないようにするため)。
   * PL側はこれを受けたら「セッションは終了しました」を表示して取得を止める。
   */
  function buildSyncEndPayload(opts) {
    var o = opts || {};
    return {
      format: SYNC_FORMAT,
      version: 1,
      session: 'ended',
      sentAt: typeof o.sentAt === 'number' ? o.sentAt : Date.now(),
      state: null,
      attack: null
    };
  }

  /** 受信データがセッション終了の知らせか。 */
  function isSyncEndPayload(raw) {
    return !!(raw && typeof raw === 'object' && raw.format === SYNC_FORMAT && raw.session === 'ended');
  }

  /** 受信ペイロードが同期データとして妥当か。妥当なら正規化済み状態を返す。 */
  function parseSyncPayload(raw) {
    if (isSyncEndPayload(raw)) {
      return { ended: true, state: null, attack: null,
        sentAt: typeof raw.sentAt === 'number' ? raw.sentAt : null };
    }
    if (!raw || typeof raw !== 'object' || raw.format !== SYNC_FORMAT || !raw.state) return null;
    var st;
    try { st = normalizeState(raw.state); } catch (e) { return null; }
    var attack = null;
    if (raw.attack && typeof raw.attack.fromId === 'string' && typeof raw.attack.toId === 'string' &&
        getPiece(st, raw.attack.fromId) && getPiece(st, raw.attack.toId)) {
      attack = { fromId: raw.attack.fromId, toId: raw.attack.toId,
        damage: toInt(raw.attack.damage, 0, 0, LIMITS.maxStat) };
    }
    return { ended: false, state: st, attack: attack, sentAt: typeof raw.sentAt === 'number' ? raw.sentAt : null };
  }

  /**
   * ポーリング結果を適用すべきか。
   * 通常はリビジョンが進んだとき。中継先が作り直されてリビジョンが巻き戻っても、
   * 更新時刻 (updatedAt) が新しければ追従する (再読み込み不要)。
   */
  function shouldApplySync(lastRevision, incomingRevision, lastUpdatedAt, incomingUpdatedAt) {
    if (typeof incomingRevision !== 'number' || !isFinite(incomingRevision)) return false;
    var last = typeof lastRevision === 'number' ? lastRevision : 0;
    if (incomingRevision > last) return true;
    if (typeof incomingUpdatedAt === 'string' && incomingUpdatedAt &&
        incomingUpdatedAt !== lastUpdatedAt &&
        (typeof lastUpdatedAt !== 'string' || !lastUpdatedAt || incomingUpdatedAt > lastUpdatedAt)) {
      return true;
    }
    return false;
  }


  return {
    STATE_VERSION: STATE_VERSION,
    FACTIONS: FACTIONS,
    METRICS: METRICS,
    LIMITS: LIMITS,
    toInt: toInt,
    cellKey: cellKey,
    parseCellKey: parseCellKey,
    columnLabel: columnLabel,
    cellLabel: cellLabel,
    isSafeImageSrc: isSafeImageSrc,
    sanitizeImage: sanitizeImage,
    initials: initials,
    pieceLabel: pieceLabel,
    createPiece: createPiece,
    createDefaultState: createDefaultState,
    normalizeState: normalizeState,
    getPiece: getPiece,
    pieceAt: pieceAt,
    findFreeCell: findFreeCell,
    currentActor: currentActor,
    nextActor: nextActor,
    isInTurn: isInTurn,
    countInTurn: countInTurn,
    isBattleStarted: isBattleStarted,
    sortOrderByDex: sortOrderByDex,
    addPiece: addPiece,
    removePiece: removePiece,
    excludePiece: excludePiece,
    includePiece: includePiece,
    moveOrder: moveOrder,
    nextTurn: nextTurn,
    startNewRound: startNewRound,
    setActive: setActive,
    movePiece: movePiece,
    resizeBoard: resizeBoard,
    setCellFlag: setCellFlag,
    hasCell: hasCell,
    distance: distance,
    cellsInRange: cellsInRange,
    parseDice: parseDice,
    rollDice: rollDice,
    parseCcfoliaCharacters: parseCcfoliaCharacters,
    addLog: addLog,
    isSecretFromPL: isSecretFromPL,
    plVisibleName: plVisibleName,
    isMoveWithinRadius: isMoveWithinRadius,
    pushBackup: pushBackup,
    hashUnlockCode: hashUnlockCode,
    isLockToken: isLockToken,
    verifyUnlockCode: verifyUnlockCode,
    parsePlLock: parsePlLock,
    buildPlLink: buildPlLink,
    decideInitialView: decideInitialView,
    slideDurationMs: slideDurationMs,
    animationsEnabled: animationsEnabled,
    diffForAnimation: diffForAnimation,
    STATUS_PRESETS: STATUS_PRESETS,
    normalizeStatuses: normalizeStatuses,
    statusIcon: statusIcon,
    tickStatuses: tickStatuses,
    pieceCells: pieceCells,
    isWall: isWall,
    reachableCells: reachableCells,
    moveRadiusOf: moveRadiusOf,
    canMoveTo: canMoveTo,
    delayTurn: delayTurn,
    rollSkillCheck: rollSkillCheck,
    mergeImportedPiece: mergeImportedPiece,
    createSampleState: createSampleState,
    BASE_MOVE_POINTS: BASE_MOVE_POINTS,
    BASE_ACTION_POINTS: BASE_ACTION_POINTS,
    normalizePhase: normalizePhase,
    movePointsOf: movePointsOf,
    resetPhase: resetPhase,
    phaseInfo: phaseInfo,
    isPhaseMode: isPhaseMode,
    setPhaseMode: setPhaseMode,
    moveCost: moveCost,
    phaseMoveCheck: phaseMoveCheck,
    spendMovePoints: spendMovePoints,
    phaseActionCheck: phaseActionCheck,
    advancePhase: advancePhase,
    spendActionPoint: spendActionPoint,
    shortcutAction: shortcutAction,
    adjustStat: adjustStat,
    SYNC_FORMAT: SYNC_FORMAT,
    SYNC_POLL_MS: SYNC_POLL_MS,
    SYNC_IDLE_STOP_MS: SYNC_IDLE_STOP_MS,
    DEFAULT_GAS_URL: DEFAULT_GAS_URL,
    isValidRoomCode: isValidRoomCode,
    genRoomCode: genRoomCode,
    isValidGasUrl: isValidGasUrl,
    parseSyncParams: parseSyncParams,
    buildPlSyncLink: buildPlSyncLink,
    buildPlSyncState: buildPlSyncState,
    buildSyncPayload: buildSyncPayload,
    buildSyncEndPayload: buildSyncEndPayload,
    isSyncEndPayload: isSyncEndPayload,
    syncPollDelayMs: syncPollDelayMs,
    parseSyncPayload: parseSyncPayload,
    shouldApplySync: shouldApplySync,
    SYNC_FETCH_TIMEOUT_MS: SYNC_FETCH_TIMEOUT_MS,
    SYNC_MAX_PAYLOAD_CHARS: SYNC_MAX_PAYLOAD_CHARS,
    IMPORT_MAX_BYTES: IMPORT_MAX_BYTES,
    IMPORT_MAX_PIECES: IMPORT_MAX_PIECES,
    syncRetryDelayMs: syncRetryDelayMs,
    syncPayloadChars: syncPayloadChars,
    importLimitError: importLimitError,
    History: History
  };
});
