/*
 * クトゥルフTRPG 戦闘可視化ページ: 画面描画と操作。
 * 状態操作のロジックは battle-core.js (window.BattleCore) に置く。
 */
(function () {
  'use strict';

  var C = window.BattleCore;
  /** index.html の meta[name=app-version] とスクリプト参照の ?v= と揃える (キャッシュ対策)。 */
  var APP_VERSION = '20261230-15';
  var STORAGE_KEY = 'trpg-battle-state-v1';
  var SETTINGS_KEY = 'trpg-battle-settings-v1';
  var BACKUP_KEY = 'trpg-battle-backups-v1';
  var HISTORY_KEY = 'trpg-battle-history-v1';
  var BACKUP_LIMIT = 5;
  var BACKUP_INTERVAL_MS = 60000;
  var BACKUP_MAX_BYTES = 2000000;
  var HISTORY_PERSIST_MAX_BYTES = 1500000;
  var PIECE_IMAGE_SIZE = 160;
  var BG_IMAGE_SIZE = 1600;

  var FACTION_CLASS = { 'PC': 'faction-PC', 'NPC': 'faction-NPC', '敵': 'faction-enemy', 'その他': 'faction-other' };
  var STAT_LABEL = { hp: 'HP', mp: 'MP', san: 'SAN' };

  var MAGIC_CIRCLE_SVG =
    '<svg class="magic-circle" viewBox="0 0 100 100" aria-hidden="true">' +
    '<g fill="none" stroke="#b98cff" stroke-width="1.6">' +
    '<circle cx="50" cy="50" r="47"/>' +
    '<circle cx="50" cy="50" r="41" stroke-dasharray="3 3"/>' +
    '<polygon points="50,9 74,83 12,37 88,37 26,83" stroke-width="1.2"/>' +
    '</g>' +
    '<g class="inner" fill="none" stroke="#e0c8ff" stroke-width="1.2">' +
    '<circle cx="50" cy="50" r="30"/>' +
    '<polygon points="50,20 76,65 24,65"/>' +
    '<polygon points="50,80 24,35 76,35"/>' +
    '</g>' +
    '</svg>';

  var state = C.createDefaultState();
  var history = new C.History(100);
  var settings = { viewMode: 'KP', moveRadius: 3, freeMove: false, plLockToken: null, kpCodeHash: null, animations: null,
    sync: { enabled: false, gasUrl: '', room: '' } };
  var plLocked = false;
  var ui = { selectedId: null, tool: 'move', drag: null, stroke: null, recentIds: [], attackFromId: null, zoom: 1, pinch: null };
  var pendingFx = null; // 次回描画後に再生する更新アニメーション (差分)
  var pendingAttack = null; // 攻撃演出 {fromId, toId, damage}
  var suppressSlideIds = {}; // ドラッグ確定直後の二重スライド防止
  var lastFx = null; // PL表示へ切り替えたときに直近の更新を再生するための控え
  var saveTimer = null;
  var saveFailed = false;
  var lastBackupAt = 0;
  var lastCommitKey = null;
  var lastCommitAt = 0;
  var statusTimer = null;
  var recentTimer = null;
  // PL同期で受信した表示用データを表示中か。この状態は本体保存・履歴に絶対書かない
  // (KP端末でPLリンクを開いて解除・操作しても秘匿駒やログが消えないため)。
  var syncedStateActive = false;
  var tabId = 'tab-' + Math.random().toString(36).slice(2, 10);
  var tabHeartbeatTimer = null;

  function byId(id) {
    return document.getElementById(id);
  }

  function el(tag, className, text) {
    var e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function showStatus(msg, isError, sticky) {
    var box = byId('status-msg');
    box.textContent = msg;
    box.classList.toggle('error', !!isError);
    clearTimeout(statusTimer);
    if (!sticky) statusTimer = setTimeout(function () { box.textContent = ''; }, isError ? 8000 : 3000);
  }

  /** 古い index.html がキャッシュに残っていると無い要素があるため、後から追加した要素は存在確認して使う。 */
  function on(id, type, handler) {
    var node = byId(id);
    if (node) node.addEventListener(type, handler);
  }

  function checkVersion() {
    var meta = document.querySelector('meta[name="app-version"]');
    var pageVersion = meta ? meta.getAttribute('content') : '';
    if (pageVersion === APP_VERSION) return true;
    showStatus('ページ（' + (pageVersion || '旧版') + '）とスクリプト（' + APP_VERSION + '）の版が一致しません。' +
      '古いファイルがブラウザに残っているため、Ctrl+Shift+R（スマホはページの再読み込み）で更新してください。', true, true);
    return false;
  }

  function isPL() {
    return settings.viewMode === 'PL';
  }

  function activeTool() {
    return isPL() ? 'move' : ui.tool;
  }

  function selectedPiece() {
    return ui.selectedId ? C.getPiece(state, ui.selectedId) : null;
  }

  // ---------- フェーズ制 ----------
  function phase() { return C.phaseInfo(state); }
  function phaseReasonText(reason) {
    return {
      'not-current': '今はその駒のターンではありません（行動中の駒だけが動けます）',
      'not-move-phase': '今は行動フェーズです。移動はできません（「次のキャラへ」で進めてください）',
      'no-move-points': '移動ポイントが残っていません',
      'unreachable': '残りの移動ポイントではそこまで届きません（壁に遮られている場合もあります）',
      'not-action-phase': '今は移動フェーズです。先に「移動を終える」を押してください',
      'no-action-points': '行動ポイントが残っていません'
    }[reason] || '今はその操作はできません';
  }
  /** フェーズ制でこの駒が今移動できる範囲 (残りポイント)。自由モードは従来の移動範囲。 */
  function effectiveMoveRadius(piece) {
    var info = phase();
    if (info.mode === 'phase') return info.moveLeft;
    return C.moveRadiusOf(state, piece, settings.moveRadius);
  }
  function canMoveNow(piece, to, shiftFree) {
    var info = phase();
    if (info.mode === 'phase') {
      if (settings.freeMove || shiftFree) return C.canMoveTo(state, piece, to, 99, true) && !C.isWall(state, to.x, to.y);
      return C.phaseMoveCheck(state, piece, to).ok;
    }
    return C.canMoveTo(state, piece, to, settings.moveRadius, shiftFree);
  }


  // ---------- アニメーション ----------

  /** アニメーションの実効値。未設定なら prefers-reduced-motion を尊重する。 */
  function animationsOn() {
    var reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    return C.animationsEnabled(settings.animations, reduced);
  }

  /** 更新前後の差分を取るための見た目スナップショット。secret はPL秘匿判定用。 */
  function captureVisual(st) {
    var cur = C.currentActor(st);
    return {
      pieces: st.pieces.map(function (p) {
        return { id: p.id, x: p.x, y: p.y, faction: p.faction, secret: C.isSecretFromPL(st, p),
          hp: { cur: p.hp.cur }, mp: { cur: p.mp.cur }, san: { cur: p.san.cur } };
      }),
      round: st.round,
      currentId: cur ? cur.id : null
    };
  }

  /** 変更前のスナップショットから差分を作り、描画後 (afterChange) に再生させる。 */
  function queueFx(prevVisual) {
    if (!prevVisual) { pendingFx = null; return; }
    var diff = C.diffForAnimation(prevVisual, captureVisual(state));
    diff.moves = diff.moves.filter(function (m) { return !suppressSlideIds[m.id]; });
    suppressSlideIds = {};
    pendingFx = diff;
  }

  function pieceEl(id) {
    return byId('piece-layer').querySelector('.piece[data-id="' + id + '"]');
  }

  /** 描画済みDOMに対して更新アニメーションを再生する。PLでは秘匿駒の演出を出さない。 */
  function applyFx() {
    var fx = pendingFx;
    pendingFx = null;
    var attack = pendingAttack;
    pendingAttack = null;
    if (fx || attack) lastFx = { fx: fx, attack: attack, at: Date.now() };
    if (!animationsOn()) return;
    var cs = state.board.cellSize;
    if (attack) playAttackFx(attack);
    if (!fx) return;

    // 移動スライド: 新マスに置かれた駒を旧マス位置へずらしてから滑らせる (FLIP)
    fx.moves.forEach(function (m) {
      if (isPL() && (m.secretBefore || m.secretAfter)) return; // 秘匿位置を漏らさない
      var node = pieceEl(m.id);
      if (!node) return;
      var dx = (m.from.x - m.to.x) * cs;
      var dy = (m.from.y - m.to.y) * cs;
      var dur = C.slideDurationMs(m.from, m.to);
      node.classList.add('sliding');
      node.style.transition = 'none';
      node.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
      void node.offsetWidth; // 開始位置を確定させる
      node.style.transition = 'transform ' + dur + 'ms cubic-bezier(.22,.9,.28,1)';
      node.style.transform = '';
      setTimeout(function () {
        node.classList.remove('sliding');
        node.style.transition = '';
        node.style.transform = '';
      }, dur + 60);
    });

    // 追加された駒はポップイン
    fx.added.forEach(function (a) {
      if (isPL() && a.secret) return;
      var node = pieceEl(a.id);
      if (node) node.classList.add('fx-spawn');
    });

    // 数値変化: 駒の上に増減ポップ + 行動順の行を光らせる (攻撃時は斬撃のあとに出す)
    var statDelay = attack ? 320 : 0;
    fx.statChanges.forEach(function (c) {
      if (isPL() && (c.secretBefore || c.secretAfter)) return;
      if (isPL() && c.faction === '敵') return; // PLでは敵の数値を出さない
      setTimeout(function () {
        var node = pieceEl(c.id);
        if (node) {
          var pop = el('span', 'fx-pop ' + (c.delta < 0 ? 'down' : 'up'),
            STAT_LABEL[c.stat] + ' ' + (c.delta > 0 ? '+' : '') + c.delta);
          node.appendChild(pop);
          setTimeout(function () { pop.remove(); }, 1100);
        }
        var row = byId('order-list').querySelector('.order-item[data-id="' + c.id + '"]');
        if (row) {
          row.classList.add(c.delta < 0 ? 'fx-stat-down' : 'fx-stat-up');
          setTimeout(function () { row.classList.remove('fx-stat-down', 'fx-stat-up'); }, 900);
        }
      }, statDelay);
    });

    // 行動中の切り替え: 新しい行動者を弾ませ、上部バーも光らせる
    if (fx.currentChanged && fx.currentId) {
      var curNode = pieceEl(fx.currentId);
      if (curNode) curNode.classList.add('fx-turn');
      var curRow = byId('order-list').querySelector('.order-item[data-id="' + fx.currentId + '"]');
      if (curRow) curRow.classList.add('fx-turn');
      var pill = document.querySelector('.pill-current');
      if (pill) {
        pill.classList.add('fx-pill');
        setTimeout(function () { pill.classList.remove('fx-pill'); }, 900);
      }
    }

    // ラウンド更新: 盤面中央にバナー
    if (fx.roundChanged) {
      var banner = byId('round-banner');
      if (banner) {
        banner.textContent = 'ラウンド ' + fx.round;
        banner.hidden = false;
        banner.classList.remove('show');
        void banner.offsetWidth;
        banner.classList.add('show');
        setTimeout(function () { banner.hidden = true; banner.classList.remove('show'); }, 1500);
      }
    }
  }

  /** 攻撃演出: 踏み込み + 斬撃の閃光 + 対象の揺れ/赤フラッシュ。PLでは秘匿駒が絡むと出さない。 */
  function playAttackFx(attack) {
    var from = C.getPiece(state, attack.fromId);
    var to = C.getPiece(state, attack.toId);
    if (!from || !to) return;
    if (isPL() && (isHiddenFromPL(from) || isHiddenFromPL(to))) return;
    var cs = state.board.cellSize;
    var fromEl = pieceEl(from.id);
    var toEl = pieceEl(to.id);
    var dx = to.x - from.x;
    var dy = to.y - from.y;
    var dist = Math.hypot(dx, dy) || 1;
    if (fromEl) {
      fromEl.style.setProperty('--lunge-x', (dx / dist * cs * 0.42) + 'px');
      fromEl.style.setProperty('--lunge-y', (dy / dist * cs * 0.42) + 'px');
      fromEl.classList.add('fx-lunge');
      setTimeout(function () { fromEl.classList.remove('fx-lunge'); }, 520);
    }
    var layer = byId('fx-layer');
    if (layer) {
      var x1 = (from.x + 0.5) * cs;
      var y1 = (from.y + 0.5) * cs;
      var x2 = (to.x + 0.5) * cs;
      var y2 = (to.y + 0.5) * cs;
      var len = Math.hypot(x2 - x1, y2 - y1);
      var slash = el('div', 'fx-slash');
      slash.style.width = len + 'px';
      slash.style.left = x1 + 'px';
      slash.style.top = y1 + 'px';
      slash.style.transform = 'rotate(' + Math.atan2(y2 - y1, x2 - x1) + 'rad)';
      layer.appendChild(slash);
      var impact = el('div', 'fx-impact');
      impact.style.left = x2 + 'px';
      impact.style.top = y2 + 'px';
      impact.style.width = cs + 'px';
      impact.style.height = cs + 'px';
      layer.appendChild(impact);
      setTimeout(function () { slash.remove(); impact.remove(); }, 700);
    }
    if (toEl) {
      toEl.classList.add('fx-hit');
      setTimeout(function () { toEl.classList.remove('fx-hit'); }, 620);
    }
    if (navigator.vibrate) navigator.vibrate(20);
  }

  /** 攻撃の対象選択を開始する (選択中の駒が攻撃側)。 */
  function startAttack() {
    var p = selectedPiece();
    if (!p || isPL()) return;
    var chk = C.phaseActionCheck(state, p.id);
    if (!chk.ok) { showStatus(phaseReasonText(chk.reason), true); return; }
    ui.attackFromId = p.id;
    renderBoard();
    renderEditor();
    renderQuickBar();
    showStatus('⚔ ' + p.name + ' の攻撃: 対象の駒をタップしてください（Esc・空きマスで中止）');
  }

  function cancelAttack(silent) {
    if (!ui.attackFromId) return;
    ui.attackFromId = null;
    renderBoard();
    renderEditor();
    renderQuickBar();
    if (!silent) showStatus('攻撃の対象選択をやめました');
  }

  /** 対象確定: ダメージ欄の値だけHPを減らし (0なら演出のみ)、斬撃演出を再生する。 */
  function doAttack(targetId) {
    var fromId = ui.attackFromId;
    var from = C.getPiece(state, fromId);
    var to = C.getPiece(state, targetId);
    ui.attackFromId = null;
    if (!from || !to || fromId === targetId) { renderBoard(); renderEditor(); return; }
    var dmgInput = byId('ed-attack-dmg');
    var dmg = C.toInt(dmgInput ? dmgInput.value : 0, 0, 0, C.LIMITS.maxStat);
    var exprInput = byId('ed-attack-expr');
    var dmgDetail = '';
    if (exprInput && exprInput.value.trim()) {
      try {
        var rolled = C.rollDice(exprInput.value.trim());
        dmg = Math.max(0, rolled.total);
        dmgDetail = '（' + rolled.detail + '）';
      } catch (err) { showStatus('ダメージ式エラー: ' + err.message, true); renderBoard(); renderEditor(); return; }
    }
    pendingAttack = { fromId: fromId, toId: targetId, damage: dmg };
    syncAttackEvent = { fromId: fromId, toId: targetId, damage: dmg };
    var turnInfo = null;
    var done = commit(function () {
      var old = to.hp.cur;
      if (dmg > 0) to.hp.cur = C.toInt(old - dmg, old, C.LIMITS.minStat, C.LIMITS.maxStat);
      C.addLog(state, 'attack', '攻撃: ' + from.name + ' → ' + to.name +
        (dmg > 0 ? dmgDetail + '（HP ' + old + ' → ' + to.hp.cur + '）' : '（演出のみ）'));
      var spent = C.spendActionPoint(state);
      if (spent.turn) { turnInfo = spent.turn; logTurn(spent.turn); }
      return true;
    });
    if (done === false) { pendingAttack = null; renderBoard(); renderEditor(); return; }
    renderEditor();
    showStatus('⚔ ' + from.name + ' → ' + to.name + (dmg > 0 ? '（' + dmg + 'ダメージ）' : '') +
      (turnInfo ? '。次は ' + pieceName(C.currentActor(state)) + ' の移動フェーズです' : ''));
    if (turnInfo) { var curA = C.currentActor(state); if (curA) selectPiece(curA.id); }
  }

  // ---------- 状態変更・保存 ----------

  /**
   * 取り消し可能な操作を実行する。mutate が false を返した場合は何も記録しない。
   * PL表示は閲覧専用のため、状態変更は一切受け付けない。
   * opts.coalesceKey が直前と同じで1.5秒以内なら履歴を増やさない (HP連打などを1枠にまとめる)。
   */
  function commit(mutate, opts) {
    if (syncedStateActive) {
      showStatus('これはPL表示用データです。KPの盤面は別に保存されています。' +
        '操作するには、KP表示へ戻るときに元の盤面へ復帰してください。', true, true);
      return false;
    }
    if (isPL()) return false;
    var snapshot = JSON.stringify(state);
    var prevVisual = captureVisual(state);
    var result = mutate();
    if (result === false) { pendingAttack = null; return false; }
    queueFx(prevVisual);
    var key = opts && opts.coalesceKey;
    var now = Date.now();
    if (key && key === lastCommitKey && now - lastCommitAt < 1500 && history.canUndo()) {
      history.future = [];
    } else {
      history.push(snapshot);
    }
    lastCommitKey = key || null;
    lastCommitAt = now;
    persistHistory();
    afterChange();
    return result;
  }

  function afterChange() {
    if (ui.selectedId && !C.getPiece(state, ui.selectedId)) ui.selectedId = null;
    if (ui.attackFromId && !C.getPiece(state, ui.attackFromId)) ui.attackFromId = null;
    renderAll();
    applyFx();
    renderBoardSettings();
    scheduleSave();
    scheduleSyncPush();
  }

  function undo() {
    if (isPL() || syncedStateActive) return;
    var snap = history.undo(JSON.stringify(state));
    if (!snap) {
      showStatus('取り消せる操作がありません');
      return;
    }
    var prevVisual = captureVisual(state);
    state = C.normalizeState(JSON.parse(snap));
    queueFx(prevVisual);
    C.addLog(state, 'undo', '直前の操作を取り消しました');
    clearImportResult();
    lastCommitKey = null;
    persistHistory();
    afterChange();
    showStatus('直前の操作を取り消しました');
  }

  function redo() {
    if (isPL() || syncedStateActive) return;
    var snap = history.redo(JSON.stringify(state));
    if (!snap) {
      showStatus('やり直せる操作がありません');
      return;
    }
    var prevVisual = captureVisual(state);
    state = C.normalizeState(JSON.parse(snap));
    queueFx(prevVisual);
    C.addLog(state, 'undo', '取り消した操作をやり直しました');
    clearImportResult();
    lastCommitKey = null;
    persistHistory();
    afterChange();
    showStatus('取り消した操作をやり直しました');
  }

  /** 再読み込み後もUndo/Redoできるよう履歴を保存する。大きすぎる場合は古い分から落とす。 */
  function persistHistory() {
    if (syncedStateActive) return;
    try {
      var stack = history.stack.slice(-20);
      var future = history.future.slice(-20);
      var json = JSON.stringify({ stack: stack, future: future });
      while (json.length > HISTORY_PERSIST_MAX_BYTES && (stack.length > 1 || future.length > 1)) {
        if (stack.length >= future.length && stack.length > 1) stack.shift();
        else if (future.length > 1) future.shift();
        else break;
        json = JSON.stringify({ stack: stack, future: future });
      }
      if (json.length > HISTORY_PERSIST_MAX_BYTES) {
        localStorage.removeItem(HISTORY_KEY);
        return;
      }
      localStorage.setItem(HISTORY_KEY, json);
    } catch (e) { /* 履歴保存の失敗は致命的でないため無視 */ }
  }

  function loadHistory() {
    try {
      var raw = localStorage.getItem(HISTORY_KEY);
      if (!raw) return;
      var parsed = JSON.parse(raw);
      var ok = function (list) {
        return (Array.isArray(list) ? list : []).filter(function (x) {
          if (typeof x !== 'string') return false;
          try { C.normalizeState(JSON.parse(x)); return true; } catch (e) { return false; }
        }).slice(-100);
      };
      history.stack = ok(parsed.stack);
      history.future = ok(parsed.future);
    } catch (e) { /* 壊れた履歴は無視 */ }
  }

  function scheduleSave() {
    if (syncedStateActive) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveLocal, 300);
  }

  function readBackups() {
    try {
      var parsed = JSON.parse(localStorage.getItem(BACKUP_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter(function (e) {
        return e && typeof e.json === 'string' && typeof e.t === 'number';
      }) : [];
    } catch (e) {
      return [];
    }
  }

  /** 世代バックアップを回す (最大5世代・1分に1回まで・大きすぎる状態は対象外)。 */
  function rotateBackup(json) {
    if (json.length > BACKUP_MAX_BYTES) return;
    var now = Date.now();
    var list = readBackups();
    if (list.length && now - lastBackupAt < BACKUP_INTERVAL_MS &&
        list[list.length - 1].json !== json) return;
    var next = C.pushBackup(list, { t: now, json: json }, BACKUP_LIMIT);
    if (next.length === list.length && next[next.length - 1] === list[list.length - 1]) return;
    try {
      localStorage.setItem(BACKUP_KEY, JSON.stringify(next));
      lastBackupAt = now;
      renderBackupOptions();
    } catch (e) { /* バックアップ保存の失敗は本体保存を妨げない */ }
  }

  function saveLocal() {
    if (syncedStateActive) return; // PL表示用データでKPの保存を上書きしない
    var json = JSON.stringify(state);
    try {
      localStorage.setItem(STORAGE_KEY, json);
      if (saveFailed) {
        saveFailed = false;
        showStatus('自動保存が復旧しました');
      }
      rotateBackup(json);
    } catch (e) {
      saveFailed = true;
      showStatus('⚠ 自動保存に失敗しています（画像が大きすぎる可能性があります）。' +
        'このままでは再読み込みで巻き戻ります。「保存」でJSONを書き出してください。', true, true);
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (e) { /* 設定保存の失敗は致命的でないため無視 */ }
  }

  function loadLocal() {
    try {
      var s = localStorage.getItem(SETTINGS_KEY);
      if (s) {
        var parsed = JSON.parse(s);
        settings.viewMode = parsed.viewMode === 'PL' ? 'PL' : 'KP';
        settings.moveRadius = C.toInt(parsed.moveRadius, 3, 1, 30);
        settings.freeMove = parsed.freeMove === true;
        settings.plLockToken = C.isLockToken(parsed.plLockToken) ? parsed.plLockToken : null;
        settings.kpCodeHash = C.isLockToken(parsed.kpCodeHash) ? parsed.kpCodeHash : null;
        settings.animations = parsed.animations === true ? true : (parsed.animations === false ? false : null);
        if (parsed.sync && typeof parsed.sync === 'object') {
          settings.sync.enabled = parsed.sync.enabled === true;
          settings.sync.gasUrl = typeof parsed.sync.gasUrl === 'string' ? parsed.sync.gasUrl : '';
          settings.sync.room = typeof parsed.sync.room === 'string' ? parsed.sync.room : '';
        }
      }
    } catch (e) { /* 壊れた設定は既定値で続行 */ }
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        state = C.normalizeState(JSON.parse(raw));
        return true;
      }
    } catch (e) {
      var backups = readBackups();
      for (var i = backups.length - 1; i >= 0; i--) {
        try {
          state = C.normalizeState(JSON.parse(backups[i].json));
          showStatus('自動保存データを読み込めなかったため、バックアップ（' +
            new Date(backups[i].t).toLocaleString('ja-JP') + '）から復元しました', true, true);
          return true;
        } catch (e2) { /* 次の世代を試す */ }
      }
      showStatus('自動保存データを読み込めなかったため、新しい戦闘で開始しました', true, true);
    }
    return false;
  }

  function pieceName(p) {
    return p ? p.name : '―';
  }

  // ---------- 描画 ----------

  function renderAll() {
    var emptyBox = byId('board-empty');
    if (emptyBox) emptyBox.hidden = isPL() || state.pieces.length > 0;
    renderTopbar();
    renderBoard();
    renderOrder();
    renderEditor();
    renderQuickBar();
    renderLog();
  }

  function renderTopbar() {
    var cur = C.currentActor(state);
    var next = C.nextActor(state);
    byId('round-num').textContent = String(state.round);
    byId('current-name').textContent = isPL() ? C.plVisibleName(state, cur) : pieceName(cur);
    byId('next-name').textContent = isPL() ? C.plVisibleName(state, next) : pieceName(next);
    renderPhaseBar(cur);
    byId('btn-undo').disabled = !history.canUndo();
    var redoBtn = byId('btn-redo');
    if (redoBtn) redoBtn.disabled = !history.canRedo();
    var undoFloat = byId('btn-undo-float');
    if (undoFloat) undoFloat.hidden = !history.canUndo() || isPL();
    document.body.classList.toggle('anim-off', !animationsOn());
    var animToggle = byId('anim-toggle');
    if (animToggle) animToggle.checked = animationsOn();
    document.body.classList.toggle('mode-pl', isPL());
    document.body.classList.toggle('mode-kp', !isPL());
    byId('btn-view-toggle').textContent = isPL() ? 'PL表示中' : 'KP表示中';
    document.body.classList.toggle('pl-locked', plLocked);
    var badge = byId('pl-lock-badge');
    if (badge) badge.hidden = !plLocked;
    var unlockBtn = byId('btn-unlock');
    if (unlockBtn) unlockBtn.hidden = !plLocked;
  }

  function renderPhaseBar(cur) {
    var bar = byId('phase-bar');
    if (!bar) return;
    var info = phase();
    var name = isPL() ? C.plVisibleName(state, cur) : pieceName(cur);
    var title = byId('phase-title');
    var detail = byId('phase-detail');
    var btn = byId('btn-phase-advance');
    var toggle = byId('phase-mode-toggle');
    if (toggle) toggle.checked = info.mode === 'phase';
    bar.classList.toggle('phase-free', info.mode !== 'phase');
    bar.classList.toggle('phase-action', info.mode === 'phase' && info.stage === 'action');
    if (!state.pieces.length) {
      if (isPL()) {
        title.textContent = 'KPの操作を待っています';
        detail.textContent = '盤面が送られるとここに表示されます';
      } else {
        title.textContent = 'まず駒を追加するかサンプルを読み込んでください';
        detail.textContent = '盤面の案内ボタン、または右側「駒の追加」から始められます';
      }
      if (btn) { btn.disabled = true; btn.textContent = '次のキャラへ ▶'; }
      return;
    }
    if (info.mode !== 'phase') {
      title.textContent = '自由操作モード';
      detail.textContent = 'フェーズ制オフ: 誰でもいつでも移動・攻撃できます';
      if (btn) { btn.disabled = C.countInTurn(state) === 0; btn.textContent = '次の行動者へ ▶'; }
      return;
    }
    if (!cur) {
      // 行動中のはずの駒がHP0・除外などで順送り対象外になっている場合。
      var atIndex = state.order.length ? C.getPiece(state, state.order[state.currentIndex]) : null;
      var downName = atIndex ? (isPL() ? C.plVisibleName(state, atIndex) : atIndex.name) : null;
      if (atIndex && atIndex.hp.max > 0 && atIndex.hp.cur <= 0 && state.downSkip !== false) {
        title.textContent = '行動中: ' + downName + '（HP0・行動不能）';
        detail.textContent = C.countInTurn(state) > 0
          ? 'HPを回復させるか、「次のキャラへ」で進めてください'
          : '動ける駒がいません。HPを回復させるか、行動順パネルの「HP0は飛ばす」を外してください';
        if (btn) { btn.disabled = C.countInTurn(state) === 0; btn.textContent = '次のキャラへ ▶'; }
        return;
      }
      title.textContent = '行動中の駒がいません';
      detail.textContent = C.countInTurn(state) > 0
        ? '「次のキャラへ」で進めてください'
        : '全員が除外中か行動不能です。行動順パネルで復帰・回復させてください';
      if (btn) { btn.disabled = C.countInTurn(state) === 0; btn.textContent = '次のキャラへ ▶'; }
      return;
    }
    if (btn) btn.disabled = false;
    if (info.stage === 'move') {
      title.textContent = '① 移動フェーズ: ' + name;
      detail.textContent = '移動ポイント残り ' + info.moveLeft + 'マス（' + '●'.repeat(info.moveLeft) + '○'.repeat(Math.max(0, info.moveMax - info.moveLeft)) + '）青緑のマスをタップ／ドラッグで移動';
      if (btn) btn.textContent = '移動を終える → 行動フェーズへ';
    } else {
      title.textContent = '② 行動フェーズ: ' + name;
      detail.textContent = '行動ポイント残り ' + info.actionLeft + '回。攻撃（Aキー）・技能判定・状態付与を1回。何もしない場合はそのまま次へ';
      if (btn) btn.textContent = '行動を終える → 次のキャラへ';
    }
  }

  function renderBoard() {
    var b = state.board;
    var board = byId('board');
    board.style.setProperty('--cs', b.cellSize + 'px');
    board.style.setProperty('--cols', String(b.cols));
    board.style.setProperty('--rows', String(b.rows));
    board.className = 'board tool-' + activeTool() + (ui.attackFromId ? ' attacking-mode' : '');

    var bg = byId('board-bg');
    if (b.background) {
      if (bg.getAttribute('src') !== b.background) bg.src = b.background;
      bg.hidden = false;
    } else {
      bg.hidden = true;
      bg.removeAttribute('src');
    }

    bg.style.transform = 'translate(' + (b.bgX || 0) + 'px,' + (b.bgY || 0) + 'px) scale(' + ((b.bgScale || 100) / 100) + ')';
    applyZoom();
    renderMoveLayer();
    renderRangeLayer();
    renderPieces();
    renderCellLayer('wall-layer', state.walls || [], 'wall');
    renderCellLayer('warn-layer', state.warnings, 'warn');
    renderCellLayer('mask-layer', state.masks, 'mask');
  }

  function applyZoom() {
    var board = byId('board');
    var wrap = byId('board-wrap');
    if (!board || !wrap) return;
    var bw = state.board.cols * state.board.cellSize;
    var bh = state.board.rows * state.board.cellSize;
    board.style.transform = 'scale(' + ui.zoom + ')';
    board.style.transformOrigin = '0 0';
    board.style.marginRight = Math.max(0, bw * (ui.zoom - 1)) + 'px';
    board.style.marginBottom = Math.max(0, bh * (ui.zoom - 1)) + 'px';
    var label = byId('zoom-label');
    if (label) label.textContent = Math.round(ui.zoom * 100) + '%';
  }
  function setZoom(z) {
    ui.zoom = Math.max(0.2, Math.min(3, z));
    applyZoom();
  }
  function zoomFit() {
    var wrap = byId('board-wrap');
    var bw = state.board.cols * state.board.cellSize;
    var bh = state.board.rows * state.board.cellSize;
    setZoom(Math.min(1, (wrap.clientWidth - 4) / bw, (wrap.clientHeight - 4) / bh));
    wrap.scrollLeft = 0; wrap.scrollTop = 0;
  }

  function placeCell(div, x, y) {
    var cs = state.board.cellSize;
    div.style.left = x * cs + 'px';
    div.style.top = y * cs + 'px';
  }

  function renderCellLayer(layerId, keys, cls) {
    var layer = byId(layerId);
    var frag = document.createDocumentFragment();
    keys.forEach(function (k) {
      var c = C.parseCellKey(k);
      if (!c) return;
      var div = el('div', 'cell ' + cls);
      placeCell(div, c.x, c.y);
      frag.appendChild(div);
    });
    layer.replaceChildren(frag);
  }

  /** PL 表示で盤面に出さない駒 (隠蔽・除外中・マスク下)。射程も出すと位置が漏れる。 */
  function isHiddenFromPL(p) {
    return isPL() && C.isSecretFromPL(state, p);
  }

  function renderRangeLayer() {
    var layer = byId('range-layer');
    var frag = document.createDocumentFragment();
    var p = selectedPiece();
    if (state.range.show && p && !isHiddenFromPL(p)) {
      C.cellsInRange(p.x, p.y, state.range.radius, state.board.cols, state.board.rows, state.range.metric)
        .forEach(function (c) {
          var div = el('div', 'cell range');
          placeCell(div, c.x, c.y);
          frag.appendChild(div);
        });
    }
    layer.replaceChildren(frag);
  }

  /** 選択中の駒の移動可能範囲 (駒移動モードのみ)。タップ移動の行き先候補を光らせる。 */
  function renderMoveLayer() {
    var layer = byId('move-layer');
    if (!layer) return;
    var frag = document.createDocumentFragment();
    var p = selectedPiece();
    var info = phase();
    var showRange = info.mode !== 'phase' || (p && p.id === info.actorId && info.stage === 'move');
    if (!isPL() && activeTool() === 'move' && p && !isHiddenFromPL(p) && !ui.drag && showRange) {
      C.reachableCells(state, p, effectiveMoveRadius(p))
        .forEach(function (c) {
          var div = el('div', 'cell move-range');
          placeCell(div, c.x, c.y);
          div.appendChild(el('span', 'move-dist', String(c.d)));
          frag.appendChild(div);
        });
    }
    layer.replaceChildren(frag);
  }

  function buildToken(p) {
    var token = el('div', 'token');
    if (p.image) {
      var img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      img.addEventListener('error', function () {
        token.replaceChildren(el('span', 'initials', C.initials(p.name)));
      });
      img.src = p.image;
      token.appendChild(img);
    } else {
      token.appendChild(el('span', 'initials', C.initials(p.name)));
    }
    return token;
  }

  function renderPieces() {
    var layer = byId('piece-layer');
    var frag = document.createDocumentFragment();
    var cur = C.currentActor(state);
    var cs = state.board.cellSize;
    state.pieces.forEach(function (p) {
      if (isHiddenFromPL(p)) return;
      var classes = ['piece', FACTION_CLASS[p.faction] || 'faction-other'];
      if (cur && cur.id === p.id) classes.push('active');
      if (p.acted) classes.push('acted');
      if (p.excluded) classes.push('excluded');
      if (ui.recentIds.indexOf(p.id) >= 0) classes.push('recent');
      if (p.hidden) classes.push('state-hidden');
      if (p.casting) classes.push('casting');
      if (p.id === ui.selectedId) classes.push('selected');
      if (ui.attackFromId && p.id === ui.attackFromId) classes.push('attack-source');
      else if (ui.attackFromId) classes.push('attack-targetable');
      if (p.hp.max > 0 && p.hp.cur <= 0) classes.push('down');
      var div = el('div', classes.join(' '));
      div.dataset.id = p.id;
      div.style.left = p.x * cs + 'px';
      div.style.top = p.y * cs + 'px';
      div.style.width = (p.size || 1) * cs + 'px';
      div.style.height = (p.size || 1) * cs + 'px';
      div.title = p.name + '（' + C.cellLabel(p.x, p.y) + '）' + (p.excluded ? '【除外中】' : '');
      if (p.casting) div.insertAdjacentHTML('beforeend', MAGIC_CIRCLE_SVG);
      div.appendChild(buildToken(p));
      if (p.excluded) div.appendChild(el('span', 'excluded-badge', '除外'));
      var facing = el('span', 'facing-arrow', '▲');
      facing.style.transform = 'rotate(' + ((p.facing || 0) * 45) + 'deg)';
      div.appendChild(facing);
      if (p.hp.max > 0 && p.hp.cur <= 0) div.appendChild(el('span', 'down-badge', '行動不能'));
      if (p.statuses && p.statuses.length) {
        var srow = el('span', 'piece-statuses');
        p.statuses.forEach(function (st) {
          var chip = el('span', 'status-chip', C.statusIcon(st.name) + (st.rounds !== null && st.rounds !== undefined ? st.rounds : ''));
          chip.title = st.name + (st.rounds !== null && st.rounds !== undefined ? '（残り' + st.rounds + 'ラウンド）' : '');
          srow.appendChild(chip);
        });
        div.appendChild(srow);
      }
      if (p.hp.max > 0 && (!isPL() || p.faction === 'PC')) {
        var bar = el('div', 'hpbar');
        var fill = el('i');
        var ratio = Math.max(0, Math.min(1, p.hp.cur / p.hp.max));
        fill.style.width = Math.round(ratio * 100) + '%';
        if (ratio <= 0) fill.className = 'zero';
        else if (ratio <= 0.3) fill.className = 'low';
        bar.appendChild(fill);
        div.appendChild(bar);
      }
      var nameLabel = el('div', 'piece-name', C.pieceLabel(p.name));
      nameLabel.setAttribute('aria-label', p.name);
      div.appendChild(nameLabel);
      frag.appendChild(div);
    });
    layer.replaceChildren(frag);
  }

  function orderButton(act, text, label, className) {
    var b = el('button', 'btn btn-xs' + (className ? ' ' + className : ''), text);
    b.type = 'button';
    b.dataset.act = act;
    b.setAttribute('aria-label', label);
    b.title = label;
    return b;
  }

  function renderOrder() {
    var list = byId('order-list');
    var frag = document.createDocumentFragment();
    var cur = C.currentActor(state);
    var turnNo = 0;
    var excludedCount = 0;
    state.order.forEach(function (id, i) {
      var p = C.getPiece(state, id);
      if (!p) return;
      if (p.excluded) excludedCount += 1;
      if (isHiddenFromPL(p)) return;
      var classes = ['order-item', FACTION_CLASS[p.faction] || 'faction-other'];
      if (cur && cur.id === p.id) classes.push('current');
      if (p.acted) classes.push('acted');
      if (p.excluded) classes.push('excluded');
      if (p.id === ui.selectedId) classes.push('selected');
      if (ui.recentIds.indexOf(p.id) >= 0) classes.push('recent');
      var li = el('li', classes.join(' '));
      li.dataset.id = p.id;
      li.appendChild(el('span', 'ord-no', p.excluded ? '除' : String(++turnNo)));
      var main = el('span', 'ord-main');
      if (cur && cur.id === p.id) main.appendChild(el('span', 'ord-current-badge', '▶ 行動中'));
      main.appendChild(el('span', 'ord-name', p.name + (p.hidden ? '（隠蔽）' : '') + (p.casting ? '（詠唱）' : '')));
      if (p.excluded) main.appendChild(el('span', 'ord-flag', '除外中（順送りで飛ばす）'));
      var showStats = !isPL() || p.faction === 'PC';
      var tie = showStats && state.order.some(function (oid) { var o = C.getPiece(state, oid); return o && o.id !== p.id && o.dex === p.dex; });
      if (tie) main.appendChild(el('span', 'ord-flag', 'DEX同値'));
      if (p.hp.max > 0 && p.hp.cur <= 0) main.appendChild(el('span', 'ord-flag down-flag', '行動不能（HP0）'));
      if (p.statuses && p.statuses.length) {
        main.appendChild(el('span', 'ord-statuses', p.statuses.map(function (st) {
          return C.statusIcon(st.name) + st.name + (st.rounds !== null && st.rounds !== undefined ? ' 残' + st.rounds + 'R' : '');
        }).join('　')));
      }
      if (showStats) {
        main.appendChild(el('span', 'ord-stats',
          'HP ' + p.hp.cur + '/' + p.hp.max + '　MP ' + p.mp.cur + '/' + p.mp.max + '　SAN ' + p.san.cur + '/' + p.san.max));
      }
      li.appendChild(main);
      if (showStats) li.appendChild(el('span', 'ord-dex', 'DEX ' + p.dex));
      var moves = el('span', 'ord-move kp-only');
      var up = orderButton('up', '▲', p.name + 'を1つ上へ');
      up.disabled = i === 0;
      var down = orderButton('down', '▼', p.name + 'を1つ下へ');
      down.disabled = i === state.order.length - 1;
      moves.appendChild(up);
      moves.appendChild(down);
      li.appendChild(moves);
      var acts = el('span', 'ord-act kp-only');
      acts.appendChild(p.excluded
        ? orderButton('include', '復帰', p.name + 'を行動順に復帰', 'btn-include')
        : orderButton('exclude', '除外', p.name + 'を除外（順送りで飛ばす）', 'btn-exclude'));
      if (!p.excluded) acts.appendChild(orderButton('delay', '待機', p.name + 'を待機（行動順の末尾へ）', 'btn-delay'));
      acts.appendChild(orderButton('delete', '✕', p.name + 'を削除', 'btn-danger'));
      li.appendChild(acts);
      frag.appendChild(li);
    });
    list.replaceChildren(frag);
    byId('order-empty').hidden = state.order.length > 0;
    var note = byId('order-excluded-note');
    if (note) {
      note.hidden = excludedCount === 0 || isPL();
      note.textContent = '除外中 ' + excludedCount + '件: 順送りで飛ばします。「復帰」で元の位置に戻ります。';
    }
  }

  function setFieldValue(id, value) {
    var input = byId(id);
    if (input.type === 'checkbox') input.checked = !!value;
    else input.value = value;
  }


  /** 盤面下の操作バー: 選択駒の定番操作を編集欄までスクロールせずに行えるようにする。PL表示では出さない。 */
  function renderQuickBar() {
    var bar = byId('quick-bar');
    if (!bar) return;
    var p = selectedPiece();
    if (isPL() || !p || isHiddenFromPL(p)) { bar.hidden = true; return; }
    bar.hidden = false;
    byId('qb-name').textContent = p.name;
    byId('qb-stats').textContent = 'HP ' + p.hp.cur + '/' + p.hp.max +
      '　MP ' + p.mp.cur + '/' + p.mp.max + '　SAN ' + p.san.cur + '/' + p.san.max +
      (p.statuses && p.statuses.length ? '　' + p.statuses.map(function (st) { return C.statusIcon(st.name) + st.name; }).join(' ') : '');
    var atk = byId('qb-attack');
    if (atk) {
      atk.textContent = ui.attackFromId === p.id ? '⚔ 対象を選んでください' : '⚔ 攻撃';
      var chk = C.phaseActionCheck(state, p.id);
      atk.disabled = !chk.ok && !ui.attackFromId;
      atk.title = chk.ok ? 'この駒で攻撃 (Aキー)。押したあと対象の駒をクリック' : phaseReasonText(chk.reason);
    }
    var act = byId('qb-active');
    if (act) act.disabled = !!p.excluded;
  }

  function loadSample() {
    if (isPL()) return;
    if (state.pieces.length &&
        !window.confirm('現在の盤面をサンプル戦闘で上書きしますか？（元に戻すで今の盤面に戻せます）')) return;
    replaceState(C.createSampleState(), 'サンプル戦闘を読み込み');
    var first = C.currentActor(state);
    if (first) selectPiece(first.id);
    showStatus('サンプル戦闘を読み込みました。①移動フェーズで3マスまで移動 →「移動を終える」→ ②行動フェーズで攻撃1回 → 次のキャラへ、の順です');
  }

  function renderEditor() {
    var p = selectedPiece();
    if (isPL() || (p && isHiddenFromPL(p))) p = null;
    byId('editor').hidden = !p;
    byId('editor-empty').hidden = !!p;
    if (!p) return;
    setFieldValue('ed-name', p.name);
    setFieldValue('ed-faction', p.faction);
    setFieldValue('ed-dex', p.dex);
    ['hp', 'mp', 'san'].forEach(function (k) {
      setFieldValue('ed-' + k + '-cur', p[k].cur);
      setFieldValue('ed-' + k + '-max', p[k].max);
    });
    setFieldValue('ed-mov', p.mov === null || p.mov === undefined ? '' : p.mov);
    setFieldValue('ed-size', p.size || 1);
    setFieldValue('ed-facing', p.facing || 0);
    renderStatusList(p);
    setFieldValue('ed-hidden', p.hidden);
    setFieldValue('ed-casting', p.casting);
    setFieldValue('ed-acted', p.acted);
    setFieldValue('ed-image', p.image.indexOf('data:') === 0 ? '（ファイルから読み込んだ画像）' : p.image);
    setFieldValue('ed-memo', p.memo);
    var excludeBtn = byId('ed-exclude');
    if (excludeBtn) excludeBtn.textContent = p.excluded ? '除外から復帰' : 'この駒を除外';
    byId('ed-set-active').disabled = !!p.excluded;
    var atkCancel = byId('ed-attack-cancel');
    if (atkCancel) atkCancel.hidden = !ui.attackFromId;
  }

  function renderStatusList(p) {
    var box = byId('ed-status-list');
    if (!box) return;
    var frag = document.createDocumentFragment();
    if (!p.statuses || !p.statuses.length) frag.appendChild(el('span', 'note', '状態なし'));
    (p.statuses || []).forEach(function (st, i) {
      var chip = el('span', 'status-chip-lg', C.statusIcon(st.name) + ' ' + st.name +
        (st.rounds !== null && st.rounds !== undefined ? '（残り' + st.rounds + 'R）' : ''));
      var x = el('button', 'btn btn-xs', '✕');
      x.type = 'button'; x.dataset.statusIndex = String(i);
      x.setAttribute('aria-label', st.name + 'を解除');
      chip.appendChild(x);
      frag.appendChild(chip);
    });
    box.replaceChildren(frag);
  }

  function formatTime(t) {
    if (!t) return '--:--';
    var d = new Date(t);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  }

  function renderLog() {
    var list = byId('log-list');
    if (isPL()) {
      // PL表示ではログ本文をDOMにも残さない (敵HP増減・ダイス・削除履歴の漏洩防止)
      list.replaceChildren();
      return;
    }
    var frag = document.createDocumentFragment();
    for (var i = state.log.length - 1; i >= 0; i--) {
      var e = state.log[i];
      var li = el('li', 'log-' + e.type);
      li.appendChild(el('span', 'log-time', formatTime(e.t)));
      li.appendChild(document.createTextNode(e.text));
      frag.appendChild(li);
    }
    list.replaceChildren(frag);
    var lc = byId('log-count');
    if (lc) lc.textContent = state.log.length + '件（上限' + C.LIMITS.maxLog + '件）';
  }

  function renderBoardSettings() {
    byId('cfg-cols').value = state.board.cols;
    byId('cfg-rows').value = state.board.rows;
    byId('cfg-cell').value = state.board.cellSize;
    byId('cfg-bg-url').value = state.board.background.indexOf('data:') === 0 ? '' : state.board.background;
    byId('range-show').checked = state.range.show;
    byId('range-radius').value = state.range.radius;
    byId('range-metric').value = state.range.metric;
    var ds = byId('down-skip'); if (ds) ds.checked = state.downSkip !== false;
    var bs = byId('cfg-bg-scale'); if (bs) { bs.value = state.board.bgScale || 100; byId('bg-scale-label').textContent = (state.board.bgScale || 100) + '%'; }
    var bx = byId('cfg-bg-x'); if (bx) bx.value = state.board.bgX || 0;
    var by = byId('cfg-bg-y'); if (by) by.value = state.board.bgY || 0;
  }

  function renderSettingsForm() {
    renderBoardSettings();
    var mr = byId('move-radius');
    if (mr) mr.value = settings.moveRadius;
    var mf = byId('move-free');
    if (mf) mf.checked = settings.freeMove;
    renderSyncForm();
  }

  // ---------- 選択 ----------

  function selectPiece(id, fromOrder) {
    if (ui.attackFromId && id !== ui.attackFromId) ui.attackFromId = null;
    ui.selectedId = id && C.getPiece(state, id) ? id : null;
    renderBoard();
    renderOrder();
    renderEditor();
    renderQuickBar();
    if (!ui.selectedId) return;
    // 選択連動: 相手側が見える位置まで寄せる (盤面選択→行動順、行動順選択→盤面)
    var target = fromOrder
      ? byId('piece-layer').querySelector('.piece[data-id="' + ui.selectedId + '"]')
      : byId('order-list').querySelector('.order-item[data-id="' + ui.selectedId + '"]');
    if (target && target.scrollIntoView) {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    }
  }

  // ---------- 盤面ポインタ操作 ----------

  function cellFromEvent(e) {
    var rect = byId('board').getBoundingClientRect();
    var cs = state.board.cellSize;
    var x = Math.floor((e.clientX - rect.left) / (cs * ui.zoom));
    var y = Math.floor((e.clientY - rect.top) / (cs * ui.zoom));
    if (x < 0 || y < 0 || x >= state.board.cols || y >= state.board.rows) return null;
    return { x: x, y: y };
  }

  function onBoardPointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    var tool = activeTool();
    var pieceEl = e.target.closest ? e.target.closest('.piece') : null;

    if (tool === 'move') {
      if (isPL()) {
        // PL表示は閲覧専用: 選択だけ許可し、ドラッグ・タップ移動はしない
        selectPiece(pieceEl ? pieceEl.dataset.id : null);
        return;
      }
      if (ui.attackFromId) {
        if (pieceEl && pieceEl.dataset.id !== ui.attackFromId) doAttack(pieceEl.dataset.id);
        else cancelAttack();
        return;
      }
      if (pieceEl) { startDrag(e, pieceEl); return; }
      // 選択中の駒があれば、移動範囲内のマスのタップでそのまま移動する
      var sel = selectedPiece();
      var cell = cellFromEvent(e);
      if (sel && cell && !isHiddenFromPL(sel) && !(cell.x === sel.x && cell.y === sel.y)) {
        if (settings.freeMove || canMoveNow(sel, cell, false)) moveSelectedTo(cell);
        else if (phase().mode === 'phase' && sel.id === phase().actorId) {
          showStatus(phaseReasonText(C.phaseMoveCheck(state, sel, cell).reason), true);
        } else selectPiece(null);
      } else {
        selectPiece(null);
      }
      return;
    }

    var cell = cellFromEvent(e);
    if (!cell) return;
    e.preventDefault();
    if (tool === 'warn') {
      var on = !C.hasCell(state.warnings, cell.x, cell.y);
      commit(function () {
        C.setCellFlag(state.warnings, cell.x, cell.y, on);
        C.addLog(state, 'warn', (on ? '予告範囲を設置: ' : '予告範囲を解除: ') + C.cellLabel(cell.x, cell.y));
      });
      return;
    }
    if (tool === 'wall') {
      var won = !C.hasCell(state.walls, cell.x, cell.y);
      ui.stroke = { snapshot: JSON.stringify(state), on: won, count: 0, pointerId: e.pointerId, key: 'walls' };
      byId('board').setPointerCapture(e.pointerId);
      paintCell(cell);
      return;
    }
    // マスク塗り/消しはドラッグ中のマスをまとめて 1 操作として記録する
    ui.stroke = { snapshot: JSON.stringify(state), on: tool === 'mask-paint', count: 0, pointerId: e.pointerId, key: 'masks' };
    byId('board').setPointerCapture(e.pointerId);
    paintCell(cell);
  }

  function paintCell(cell) {
    if (!ui.stroke || !cell) return;
    var key = ui.stroke.key || 'masks';
    if (C.setCellFlag(state[key], cell.x, cell.y, ui.stroke.on)) {
      ui.stroke.count += 1;
      renderCellLayer(key === 'walls' ? 'wall-layer' : 'mask-layer', state[key], key === 'walls' ? 'wall' : 'mask');
    }
  }

  function onBoardPointerMove(e) {
    if (ui.stroke && e.pointerId === ui.stroke.pointerId) {
      paintCell(cellFromEvent(e));
    }
  }

  function onBoardPointerUp(e) {
    if (!ui.stroke || e.pointerId !== ui.stroke.pointerId) return;
    var stroke = ui.stroke;
    ui.stroke = null;
    if (stroke.count > 0) {
      if (isPL()) { renderBoard(); return; }
      history.push(stroke.snapshot);
      lastCommitKey = null;
      persistHistory();
      var label = stroke.key === 'walls' ? '壁' : 'マスク';
      C.addLog(state, stroke.key === 'walls' ? 'board' : 'mask', (stroke.on ? label + 'を設置しました: ' : label + 'を消しました: ') + stroke.count + 'マス');
      afterChange();
    }
  }

  function startDrag(e, pieceEl) {
    var id = pieceEl.dataset.id;
    var p = C.getPiece(state, id);
    if (!p) return;
    e.preventDefault();
    if (ui.selectedId !== id) {
      ui.selectedId = id;
      renderOrder();
      renderEditor();
      renderMoveLayer();
      renderRangeLayer();
      byId('piece-layer').querySelectorAll('.piece').forEach(function (n) {
        n.classList.toggle('selected', n.dataset.id === id);
      });
    }
    ui.drag = {
      id: id,
      el: pieceEl,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: p.x * state.board.cellSize,
      originTop: p.y * state.board.cellSize,
      moved: false,
      touch: e.pointerType === 'touch',
      snapX: p.x,
      snapY: p.y
    };
    pieceEl.setPointerCapture(e.pointerId);
    pieceEl.classList.add('dragging');
    renderMoveLayer();
    pieceEl.addEventListener('pointermove', onDragMove);
    pieceEl.addEventListener('pointerup', onDragEnd);
    pieceEl.addEventListener('pointercancel', onDragEnd);
  }

  function dragTargetCell(d, e) {
    var cs = state.board.cellSize;
    var left = d.originLeft + (e.clientX - d.startX) / ui.zoom;
    var top = d.originTop + (e.clientY - d.startY) / ui.zoom;
    return {
      left: left,
      top: top,
      x: C.toInt(Math.round(left / cs), 0, 0, state.board.cols - 1),
      y: C.toInt(Math.round(top / cs), 0, 0, state.board.rows - 1)
    };
  }

  function onDragMove(e) {
    var d = ui.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 6) d.moved = true;
    if (!d.moved) return;
    var t = dragTargetCell(d, e);
    // タッチでは指で駒が隠れないよう少し上に浮かせて追従させる
    var lift = d.touch ? state.board.cellSize * 0.7 : 0;
    d.el.style.left = t.left + 'px';
    d.el.style.top = (t.top - lift) + 'px';
    var ind = byId('drop-indicator');
    placeCell(ind, t.x, t.y);
    ind.hidden = false;
    var origin = C.getPiece(state, d.id);
    var outOfRange = origin && !settings.freeMove &&
      !canMoveNow(origin, t, !!e.shiftKey && !C.isWall(state, t.x, t.y));
    ind.classList.toggle('out-range', !!outOfRange);
    var label = byId('drop-label');
    if (label) label.textContent = C.cellLabel(t.x, t.y);
    if ((t.x !== d.snapX || t.y !== d.snapY)) {
      d.snapX = t.x; d.snapY = t.y;
      if (navigator.vibrate) navigator.vibrate(8);
    }
  }

  function onDragEnd(e) {
    var d = ui.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    ui.drag = null;
    d.el.removeEventListener('pointermove', onDragMove);
    d.el.removeEventListener('pointerup', onDragEnd);
    d.el.removeEventListener('pointercancel', onDragEnd);
    d.el.classList.remove('dragging');
    byId('drop-indicator').hidden = true;
    if (!d.moved || e.type === 'pointercancel') {
      renderBoard();
      return;
    }
    var t = dragTargetCell(d, e);
    var origin = C.getPiece(state, d.id);
    if (origin && !settings.freeMove &&
        !canMoveNow(origin, t, !!e.shiftKey && !C.isWall(state, t.x, t.y))) {
      renderBoard();
      showStatus(C.isWall(state, t.x, t.y) ? '壁マスには置けません'
        : (phase().mode === 'phase' ? phaseReasonText(C.phaseMoveCheck(state, origin, t).reason)
          : '移動範囲（' + C.moveRadiusOf(state, origin, settings.moveRadius) + 'マス）の外、または壁に遮られています。遠くへ置く場合はShiftを押しながら離すか、「移動制限なし」を入れてください'), true);
      return;
    }
    suppressSlideIds[d.id] = true; // ドラッグで既に追従しているためスライド再生しない
    if (commitMove(d.id, t.x, t.y) === false) { suppressSlideIds = {}; renderBoard(); }
  }

  /** 駒移動を1操作として記録する (ドラッグ／タップ移動 共通)。 */
  function commitMove(id, x, y) {
    return commit(function () {
      var p = C.getPiece(state, id);
      var info = phase();
      var cost = null;
      if (info.mode === 'phase' && !settings.freeMove) {
        var chk = C.phaseMoveCheck(state, p, { x: x, y: y });
        if (!chk.ok) return false;
        cost = chk.cost;
      }
      var r = C.movePiece(state, id, x, y);
      if (!r) return false;
      var text = '移動: ' + p.name + ' ' + C.cellLabel(r.from.x, r.from.y) + ' → ' + C.cellLabel(r.to.x, r.to.y);
      var other = C.pieceAt(state, r.to.x, r.to.y, id);
      if (other) text += '（' + other.name + 'と同じマス）';
      if (cost !== null) {
        var spent = C.spendMovePoints(state, cost);
        text += '（移動ポイント ' + cost + '消費、残り' + spent.moveLeft + '）';
        if (spent.stage === 'action') text += ' → 行動フェーズ';
      }
      C.addLog(state, 'move', text);
      return true;
    });
  }

  function moveSelectedTo(cell) {
    var sel = selectedPiece();
    if (!sel) return;
    if (commitMove(sel.id, cell.x, cell.y) !== false) {
      var info = phase();
      showStatus(sel.name + ' を ' + C.cellLabel(cell.x, cell.y) + ' へ移動しました' +
        (info.mode === 'phase' ? (info.stage === 'action' ? '。移動ポイントを使い切りました。行動フェーズです' : '。移動ポイント残り' + info.moveLeft + 'マス') : ''));
    }
  }

  // ---------- 行動順 ----------

  function logTurn(info) {
    if (!info) return;
    var from = C.getPiece(state, info.fromId);
    var to = C.getPiece(state, info.toId);
    C.addLog(state, 'turn', '順送り: ' + pieceName(from) + ' → ' + pieceName(to));
    if (info.newRound) C.addLog(state, 'round', 'ラウンド' + info.round + '開始');
    (info.expired || []).forEach(function (ex) { C.addLog(state, 'stat', '状態終了: ' + ex.pieceName + '「' + ex.name + '」'); });
  }

  function nextTurn() {
    if (!state.order.length) return;
    var info = phase();
    var advanced = null;
    commit(function () {
      var r = C.advancePhase(state);
      advanced = r;
      if (r.turn) logTurn(r.turn);
      else C.addLog(state, 'turn', '移動フェーズ終了 → 行動フェーズ: ' + pieceName(C.currentActor(state)));
    });
    if (advanced && advanced.turn) {
      var cur = C.currentActor(state);
      if (cur) selectPiece(cur.id);
      showStatus('次は ' + pieceName(cur) + ' の移動フェーズです（移動ポイント' + phase().moveLeft + 'マス）');
    } else if (advanced) {
      showStatus('行動フェーズです。攻撃・技能判定・状態付与を1回、または「行動を終える」で次のキャラへ');
    }
    void info;
  }

  function newRound() {
    if (!window.confirm('ラウンドを更新しますか？（全員の行動済みが解除されます。元に戻すで復元できます）')) return;
    commit(function () {
      var r = C.startNewRound(state);
      C.addLog(state, 'round', 'ラウンド更新: ラウンド' + r + '開始（先頭: ' + pieceName(C.currentActor(state)) + '）');
      (state.lastExpired || []).forEach(function (ex) { C.addLog(state, 'stat', '状態終了: ' + ex.pieceName + '「' + ex.name + '」'); });
    });
  }

  function onOrderClick(e) {
    var li = e.target.closest('.order-item');
    if (!li) return;
    var id = li.dataset.id;
    var btn = e.target.closest('button[data-act]');
    if (!btn) {
      selectPiece(id, true);
      return;
    }
    if (isPL()) { selectPiece(id, true); return; }
    var act = btn.dataset.act;
    if (act === 'delay') {
      commit(function () {
        if (!C.delayTurn(state, id)) return false;
        C.addLog(state, 'order', '待機: ' + C.getPiece(state, id).name + '（行動順の末尾へ）');
      });
    } else if (act === 'delete') {
      deletePiece(id);
    } else if (act === 'exclude') {
      excludePiece(id);
    } else if (act === 'include') {
      includePiece(id);
    } else {
      var delta = act === 'up' ? -1 : 1;
      commit(function () {
        if (!C.moveOrder(state, id, delta)) return false;
        C.addLog(state, 'order', '行動順変更: ' + C.getPiece(state, id).name + 'を' + (delta < 0 ? '上' : '下') + 'へ');
      });
    }
  }

  /** 行動中の駒の削除・除外で行動中が移った (ラウンドが進んだ) ことをログに残す。 */
  function logTurnPassed(beforeCurId, beforeRound) {
    var cur = C.currentActor(state);
    if (!beforeCurId || (cur && cur.id === beforeCurId)) return;
    C.addLog(state, 'turn', '行動中を変更: ' + pieceName(cur));
    if (state.round !== beforeRound) C.addLog(state, 'round', 'ラウンド' + state.round + '開始');
  }

  function deletePiece(id) {
    var p = C.getPiece(state, id);
    if (!p) return;
    if (!window.confirm('「' + p.name + '」を削除しますか？（元に戻すで復元できます）')) return;
    var name = p.name;
    var done = commit(function () {
      var cur = C.currentActor(state);
      var round = state.round;
      if (!C.removePiece(state, id)) return false;
      C.addLog(state, 'piece', '駒を削除: ' + name);
      logTurnPassed(cur && cur.id === id ? id : null, round);
      return true;
    });
    if (done) showStatus('「' + name + '」を削除しました（元に戻すで復元できます）');
  }

  function excludePiece(id) {
    var done = commit(function () {
      var cur = C.currentActor(state);
      var round = state.round;
      var r = C.excludePiece(state, id);
      if (!r) return false;
      C.addLog(state, 'order', '除外: ' + r.piece.name + '（順送りで飛ばします）');
      logTurnPassed(cur && cur.id === id ? id : null, round);
      return r.piece;
    });
    if (done) showStatus('「' + done.name + '」を除外しました。行動順の「復帰」で戻せます');
  }

  function includePiece(id) {
    var done = commit(function () {
      var p = C.includePiece(state, id);
      if (!p) return false;
      C.addLog(state, 'order', '復帰: ' + p.name);
      return p;
    });
    if (done) showStatus('「' + done.name + '」を行動順に復帰しました');
  }

  // ---------- 駒の追加・編集 ----------

  function onAddPiece(e) {
    e.preventDefault();
    var name = byId('add-name').value.trim();
    var hpMax = C.toInt(byId('add-hp').value, 10, 0, C.LIMITS.maxStat);
    var piece = commit(function () {
      var p = C.addPiece(state, {
        name: name,
        faction: byId('add-faction').value,
        dex: byId('add-dex').value,
        hp: { cur: hpMax, max: hpMax }
      });
      C.addLog(state, 'piece', '駒を追加: ' + p.name + '（' + p.faction + ' / DEX ' + p.dex + '）');
      return p;
    });
    if (piece) {
      byId('add-name').value = '';
      selectPiece(piece.id);
    }
  }

  /** 取り込みボタン直下の結果欄に表示する (画面上部のステータスは操作中に見えないため)。 */
  function setImportResult(title, lines, isError) {
    var box = byId('ccfolia-result');
    if (!box) return;
    var list = el('ul');
    lines.forEach(function (t) { list.appendChild(el('li', '', t)); });
    box.replaceChildren(el('strong', '', (isError ? '✖ ' : '✔ ') + title), list);
    box.className = 'import-result ' + (isError ? 'error' : 'ok');
    box.hidden = false;
  }

  function clearImportResult() {
    var box = byId('ccfolia-result');
    if (!box) return;
    box.hidden = true;
    box.replaceChildren();
  }

  /** 順送り対象の中で何番目か (除外中は 0)。 */
  function turnNumber(id) {
    var n = 0;
    for (var i = 0; i < state.order.length; i++) {
      if (C.isInTurn(state, state.order[i])) n += 1;
      if (state.order[i] === id) return C.isInTurn(state, id) ? n : 0;
    }
    return 0;
  }

  /** ページ全体はスクロールさせず、盤面枠の中だけ動かして駒を見える位置に入れる。 */
  function scrollPieceIntoBoard(p) {
    var wrap = byId('board-wrap');
    var cs = state.board.cellSize;
    var left = p.x * cs;
    var top = p.y * cs;
    if (left < wrap.scrollLeft || left + cs > wrap.scrollLeft + wrap.clientWidth) wrap.scrollLeft = Math.max(0, left - cs);
    if (top < wrap.scrollTop || top + cs > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = Math.max(0, top - cs);
  }

  function markRecent(ids) {
    ui.recentIds = ids.slice();
    clearTimeout(recentTimer);
    recentTimer = setTimeout(function () {
      ui.recentIds = [];
      renderBoard();
      renderOrder();
    }, 5000);
  }

  function onImportCcfolia() {
    var input = byId('ccfolia-json');
    var parts;
    try {
      parts = C.parseCcfoliaCharacters(input.value);
    } catch (err) {
      if (!input.value.trim()) {
        setImportResult('貼り付けられたJSONがありません', [
          'いあキャラのキャラクターページで「ココフォリア駒出力」を押してコピーし、上の欄に貼り付けてから「取り込み」を押してください。'
        ], true);
      } else {
        setImportResult('取り込みに失敗しました（駒は追加していません）', [err.message], true);
      }
      showStatus('いあキャラ取り込みに失敗しました: ' + err.message, true);
      input.focus();
      return;
    }
    var faction = byId('add-faction').value;
    var modeEl = byId('ccfolia-mode');
    var mode = modeEl ? modeEl.value : 'overwrite';
    var skipped = [];
    var added = commit(function () {
      var out = [];
      parts.forEach(function (part) {
        var existing = state.pieces.filter(function (p) { return p.name === part.name; })[0];
        if (existing && mode === 'skip') { skipped.push(part.name); return; }
        if (existing && mode === 'overwrite') {
          C.mergeImportedPiece(existing, part, faction);
          C.addLog(state, 'piece', 'いあキャラ取り込み（上書き）: ' + existing.name);
          out.push(existing);
          return;
        }
        var p = C.addPiece(state, Object.assign({}, part, { faction: faction }));
        C.addLog(state, 'piece', 'いあキャラ取り込み: ' + p.name + '（' + p.faction + ' / DEX ' + p.dex + '）');
        out.push(p);
      });
      return out;
    });
    if (!added.length) {
      setImportResult('同名キャラのためスキップしました', skipped.map(function (n) { return n + '（既存の駒を維持）'; }), false);
      return;
    }
    input.value = '';
    markRecent(added.map(function (p) { return p.id; }));
    selectPiece(added[0].id);
    scrollPieceIntoBoard(added[0]);
    setImportResult(added.length + '件の駒を取り込みました（陣営: ' + faction + '）', added.map(function (p) {
      return p.name + ' — 盤面 ' + C.cellLabel(p.x, p.y) + '・行動順 ' + turnNumber(p.id) + '番目・DEX ' + p.dex +
        '・HP ' + p.hp.cur + '/' + p.hp.max + ' MP ' + p.mp.cur + '/' + p.mp.max + ' SAN ' + p.san.cur + '/' + p.san.max;
    }).concat(skipped.map(function (n) { return n + ' は同名のためスキップ'; })).concat(['盤面と行動順で光っている駒が対象です。「元に戻す」で取り消せます。']), false);
    showStatus('いあキャラから' + added.length + '件の駒を取り込みました（元に戻すで取り消せます）');
  }

  function editSelected(mutate, coalesceKey) {
    var id = ui.selectedId;
    if (!id) return;
    commit(function () {
      var p = C.getPiece(state, id);
      if (!p) return false;
      return mutate(p);
    }, coalesceKey ? { coalesceKey: coalesceKey } : null);
  }

  function onEditorChange(e) {
    var target = e.target;
    if (!target || !target.id || target.id === 'ed-image-file' || target.id === 'ed-attack-dmg' || target.id === 'ed-attack-expr' || /^ed-status-/.test(target.id)) return;
    var field = target.id;
    editSelected(function (p) {
      var m = /^ed-(hp|mp|san)-(cur|max)$/.exec(field);
      if (m) {
        var stat = p[m[1]];
        var min = m[2] === 'max' ? 0 : C.LIMITS.minStat;
        var v = C.toInt(target.value, stat[m[2]], min, C.LIMITS.maxStat);
        if (v === stat[m[2]]) { target.value = v; return false; }
        var old = stat[m[2]];
        stat[m[2]] = v;
        C.addLog(state, 'stat', '数値変更: ' + p.name + ' ' + STAT_LABEL[m[1]] + (m[2] === 'max' ? '最大' : '') + ' ' + old + ' → ' + v);
        return true;
      }
      switch (field) {
        case 'ed-name': {
          var name = target.value.trim().slice(0, C.LIMITS.maxName);
          if (!name || name === p.name) { target.value = p.name; return false; }
          C.addLog(state, 'stat', '名前変更: ' + p.name + ' → ' + name);
          p.name = name;
          return true;
        }
        case 'ed-faction':
          if (C.FACTIONS.indexOf(target.value) < 0 || target.value === p.faction) return false;
          C.addLog(state, 'stat', '陣営変更: ' + p.name + ' ' + p.faction + ' → ' + target.value);
          p.faction = target.value;
          return true;
        case 'ed-dex': {
          var dex = C.toInt(target.value, p.dex, 0, 999);
          if (dex === p.dex) { target.value = dex; return false; }
          C.addLog(state, 'stat', '数値変更: ' + p.name + ' DEX ' + p.dex + ' → ' + dex);
          p.dex = dex;
          return true;
        }
        case 'ed-mov': {
          var mov = target.value === '' ? null : C.toInt(target.value, 5, 0, 30);
          if (mov === p.mov) return false;
          p.mov = mov;
          C.addLog(state, 'stat', 'MOV変更: ' + p.name + ' ' + (mov === null ? '既定3マス' : mov + 'マス'));
          return true;
        }
        case 'ed-size': {
          var size = C.toInt(target.value, 1, 1, 4);
          if (size === p.size) return false;
          p.size = size;
          p.x = Math.min(p.x, Math.max(0, state.board.cols - size));
          p.y = Math.min(p.y, Math.max(0, state.board.rows - size));
          C.addLog(state, 'stat', '大きさ変更: ' + p.name + ' ' + size + '×' + size);
          return true;
        }
        case 'ed-facing': {
          var facing = C.toInt(target.value, 0, 0, 7);
          if (facing === p.facing) return false;
          p.facing = facing;
          return true;
        }
        case 'ed-hidden':
          p.hidden = target.checked;
          C.addLog(state, 'stat', '状態: ' + p.name + (p.hidden ? ' 隠蔽' : ' 隠蔽解除'));
          return true;
        case 'ed-casting':
          p.casting = target.checked;
          C.addLog(state, 'stat', '状態: ' + p.name + (p.casting ? ' 詠唱開始' : ' 詠唱終了'));
          return true;
        case 'ed-acted':
          p.acted = target.checked;
          C.addLog(state, 'stat', '状態: ' + p.name + (p.acted ? ' 行動済み' : ' 未行動'));
          return true;
        case 'ed-image': {
          var src = target.value.trim();
          if (src.indexOf('（') === 0) return false;
          if (!C.isSafeImageSrc(src)) {
            showStatus('使用できない画像URLです（http/https または相対パスを指定してください）', true);
            target.value = p.image;
            return false;
          }
          if (src === p.image) return false;
          p.image = src;
          C.addLog(state, 'stat', '駒画像変更: ' + p.name);
          return true;
        }
        case 'ed-memo':
          if (target.value === p.memo) return false;
          p.memo = target.value.slice(0, C.LIMITS.maxMemo);
          C.addLog(state, 'stat', 'メモ更新: ' + p.name);
          return true;
        default:
          return false;
      }
    });
  }

  function onStatButton(e) {
    var btn = e.target.closest('button[data-delta]');
    if (!btn) return;
    var key = btn.closest('.stat-row').dataset.stat;
    var delta = parseInt(btn.dataset.delta, 10);
    editSelected(function (p) {
      var old = p[key].cur;
      var v = C.toInt(old + delta, old, C.LIMITS.minStat, C.LIMITS.maxStat);
      if (v === old) return false;
      p[key].cur = v;
      C.addLog(state, 'stat', '数値変更: ' + p.name + ' ' + STAT_LABEL[key] + ' ' + old + ' → ' + v);
      return true;
    }, 'stat:' + ui.selectedId + ':' + key);
  }

  function deleteSelected() {
    var p = selectedPiece();
    if (p) deletePiece(p.id);
  }

  function toggleExcludeSelected() {
    var p = selectedPiece();
    if (!p) return;
    if (p.excluded) includePiece(p.id);
    else excludePiece(p.id);
  }

  function setSelectedActive() {
    var p = selectedPiece();
    if (!p) return;
    if (p.excluded) {
      showStatus('除外中の駒は行動中にできません。先に「除外から復帰」してください', true);
      return;
    }
    commit(function () {
      if (!C.setActive(state, p.id)) return false;
      C.addLog(state, 'turn', '行動中を変更: ' + p.name);
    });
  }

  // ---------- 画像ファイル ----------

  /** 画像ファイルを縮小して data URL にする (localStorage 容量対策)。 */
  function readImageFile(file, maxSize, mime) {
    return new Promise(function (resolve, reject) {
      if (!file || !/^image\//.test(file.type)) {
        reject(new Error('画像ファイルを選択してください'));
        return;
      }
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('ファイルを読み込めませんでした')); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { reject(new Error('画像として読み込めませんでした')); };
        img.onload = function () {
          var scale = Math.min(1, maxSize / Math.max(img.width, img.height));
          var w = Math.max(1, Math.round(img.width * scale));
          var h = Math.max(1, Math.round(img.height * scale));
          var canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          canvas.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL(mime, 0.85));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function onPieceImageFile(e) {
    var input = e.target;
    var file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    readImageFile(file, PIECE_IMAGE_SIZE, 'image/png').then(function (dataUrl) {
      editSelected(function (p) {
        p.image = dataUrl;
        C.addLog(state, 'stat', '駒画像変更: ' + p.name + '（ファイル）');
        return true;
      });
    }, function (err) { showStatus(err.message, true); });
  }

  function onBgFile(e) {
    var input = e.target;
    var file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    readImageFile(file, BG_IMAGE_SIZE, 'image/jpeg').then(function (dataUrl) {
      commit(function () {
        state.board.background = dataUrl;
        C.addLog(state, 'board', '背景画像を変更（ファイル）');
      });
    }, function (err) { showStatus(err.message, true); });
  }

  // ---------- 盤面設定・マスク・射程 ----------

  function onBoardForm(e) {
    e.preventDefault();
    commit(function () {
      var b = state.board;
      var before = b.cols + '×' + b.rows + ' / ' + b.cellSize + 'px';
      C.resizeBoard(state, byId('cfg-cols').value, byId('cfg-rows').value, byId('cfg-cell').value);
      var after = b.cols + '×' + b.rows + ' / ' + b.cellSize + 'px';
      if (before === after) return false;
      C.addLog(state, 'board', '盤面変更: ' + before + ' → ' + after);
    });
    renderBoardSettings();
  }

  function applyBgUrl() {
    var src = byId('cfg-bg-url').value.trim();
    if (!C.isSafeImageSrc(src)) {
      showStatus('使用できない画像URLです（http/https または相対パスを指定してください）', true);
      return;
    }
    commit(function () {
      if (src === state.board.background) return false;
      state.board.background = src;
      C.addLog(state, 'board', src ? '背景画像を変更' : '背景画像を解除');
    });
  }

  function clearBg() {
    byId('cfg-bg-url').value = '';
    commit(function () {
      if (!state.board.background) return false;
      state.board.background = '';
      C.addLog(state, 'board', '背景画像を解除');
    });
  }

  function fillMasks() {
    if (!window.confirm('盤面全体をマスクしますか？（元に戻すで復元できます）')) return;
    commit(function () {
      var before = state.masks.length;
      state.masks = [];
      for (var y = 0; y < state.board.rows; y++) {
        for (var x = 0; x < state.board.cols; x++) state.masks.push(C.cellKey(x, y));
      }
      if (before === state.masks.length) return false;
      C.addLog(state, 'mask', '全マスをマスク');
    });
  }

  function clearList(key, text) {
    if (!state[key].length) return;
    if (!window.confirm(text + 'しますか？（元に戻すで復元できます）')) return;
    commit(function () {
      if (!state[key].length) return false;
      state[key] = [];
      C.addLog(state, key === 'masks' ? 'mask' : (key === 'walls' ? 'board' : 'warn'), text);
    });
  }

  function onRangeChange() {
    state.range.show = byId('range-show').checked;
    state.range.radius = C.toInt(byId('range-radius').value, state.range.radius, 0, C.LIMITS.maxRadius);
    state.range.metric = C.METRICS.indexOf(byId('range-metric').value) >= 0 ? byId('range-metric').value : 'chebyshev';
    if (state.range.show && !selectedPiece()) showStatus('射程の中心にする駒を選択してください');
    renderRangeLayer();
    scheduleSave();
  }

  function onToolChange(e) {
    if (e.target.name !== 'tool') return;
    ui.tool = e.target.value;
    renderBoard();
  }

  // ---------- ダイス ----------

  function roll(expr) {
    if (isPL()) return;
    var box = byId('dice-result');
    var result;
    try {
      result = C.rollDice(expr);
    } catch (err) {
      box.className = 'dice-result error';
      box.textContent = err.message;
      return;
    }
    var label = byId('dice-label').value.trim().slice(0, 40);
    box.className = 'dice-result';
    box.replaceChildren(
      el('span', 'total', String(result.total)),
      document.createTextNode('　' + (label ? label + '：' : '') + result.detail)
    );
    commit(function () {
      C.addLog(state, 'dice', 'ダイス: ' + (label ? label + ' ' : '') + result.detail);
    });
  }

  // ---------- 保存・読込 ----------

  function timestamp() {
    var d = new Date();
    function p2(n) { return ('0' + n).slice(-2); }
    return d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes());
  }

  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function renderBackupOptions() {
    var sel = byId('backup-select');
    if (!sel) return;
    var list = readBackups();
    var frag = document.createDocumentFragment();
    if (!list.length) {
      var none = el('option', '', '（バックアップなし）');
      none.value = '';
      frag.appendChild(none);
    }
    for (var i = list.length - 1; i >= 0; i--) {
      var opt = el('option', '', new Date(list[i].t).toLocaleString('ja-JP') + ' の状態');
      opt.value = String(i);
      frag.appendChild(opt);
    }
    sel.replaceChildren(frag);
    var btn = byId('btn-backup-restore');
    if (btn) btn.disabled = !list.length;
  }

  function restoreBackup() {
    if (isPL()) return;
    var sel = byId('backup-select');
    var list = readBackups();
    var idx = sel ? parseInt(sel.value, 10) : -1;
    if (!list[idx]) {
      showStatus('復元できるバックアップがありません', true);
      return;
    }
    var loaded;
    try {
      loaded = C.normalizeState(JSON.parse(list[idx].json));
    } catch (e) {
      showStatus('バックアップを読み込めませんでした', true);
      return;
    }
    var label = new Date(list[idx].t).toLocaleString('ja-JP');
    if (!window.confirm('現在の盤面をバックアップ（' + label + '）の状態に戻しますか？（元に戻すで復元前に戻せます）')) return;
    replaceState(loaded, 'バックアップから復元: ' + label);
    showStatus('バックアップ（' + label + '）から復元しました');
  }

  function exportJson() {
    if (syncedStateActive) { showStatus('PL表示用データは書き出せません。KP盤面に戻ってから保存してください。', true); return; }
    var data = { format: 'trpg-battle', version: C.STATE_VERSION, exportedAt: new Date().toISOString(), state: state };
    download('trpg-battle-' + timestamp() + '.json', JSON.stringify(data, null, 2), 'application/json');
    showStatus('JSONファイルを書き出しました');
  }

  function replaceState(newState, logText) {
    ui.selectedId = null;
    commit(function () {
      state = newState;
      C.addLog(state, 'info', logText);
    });
  }

  function importJsonFile(e) {
    if (syncedStateActive) { showStatus('PL表示用データ表示中は読み込めません。KP盤面に戻ってから読み込んでください。', true); e.target.value=''; return; }
    var input = e.target;
    var file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    var sizeErr = C.importLimitError(file.size, null);
    if (sizeErr) { showStatus(sizeErr, true); return; }
    var reader = new FileReader();
    reader.onerror = function () { showStatus('ファイルを読み込めませんでした', true); };
    reader.onload = function () {
      var loaded;
      try {
        var parsedJson = JSON.parse(reader.result);
        var rawState = parsedJson && parsedJson.format === 'trpg-battle' && parsedJson.state
          ? parsedJson.state : parsedJson;
        var pieceErr = C.importLimitError(null,
          rawState && Array.isArray(rawState.pieces) ? rawState.pieces.length : 0);
        if (pieceErr) { showStatus(pieceErr, true); return; }
        loaded = C.normalizeState(parsedJson);
      } catch (err) {
        showStatus('JSONを読み込めませんでした: ' + err.message, true);
        return;
      }
      if (state.pieces.length &&
          !window.confirm('現在の盤面を「' + file.name + '」で上書きしますか？（元に戻すで読込前に戻せます）')) return;
      replaceState(loaded, 'JSON読み込み: ' + file.name);
      showStatus('「' + file.name + '」を読み込みました（元に戻すで読込前に戻せます）');
    };
    reader.readAsText(file);
  }

  function skillCheck() {
    if (isPL()) return;
    var chk = C.phaseActionCheck(state);
    if (!chk.ok) { showStatus(phaseReasonText(chk.reason), true); return; }
    var skill = byId('skill-value') ? byId('skill-value').value : 50;
    var bonus = byId('skill-bonus') ? parseInt(byId('skill-bonus').value, 10) : 0;
    var r = C.rollSkillCheck(skill, bonus);
    var label = byId('dice-label').value.trim().slice(0, 40);
    var bpText = r.bonus > 0 ? 'ボーナス' + r.bonus : (r.bonus < 0 ? 'ペナルティ' + (-r.bonus) : '');
    var detail = '1D100' + (bpText ? '（' + bpText + '）' : '') + ' → ' + r.value +
      ' / 技能値' + r.skill + ' = ' + r.label;
    var box = byId('dice-result');
    box.className = 'dice-result ' + (r.success ? 'success' : 'fail');
    box.replaceChildren(el('span', 'total', String(r.value)),
      document.createTextNode('　' + (label ? label + '：' : '') + detail));
    var turnInfo = null;
    commit(function () {
      C.addLog(state, 'dice', '技能判定: ' + (label ? label + ' ' : '') + detail);
      var spent = C.spendActionPoint(state);
      if (spent.turn) { turnInfo = spent.turn; logTurn(spent.turn); }
    });
    if (turnInfo) {
      var cur = C.currentActor(state);
      if (cur) selectPiece(cur.id);
      showStatus('技能判定を終えました。次は ' + pieceName(cur) + ' の移動フェーズです');
    }
  }

  function exportLogJson() {
    download('trpg-battle-log-' + timestamp() + '.json',
      JSON.stringify({ exportedAt: new Date().toISOString(), round: state.round, log: state.log }, null, 2),
      'application/json');
  }

  function exportLogText() {
    var lines = state.log.map(function (e) {
      return '[' + new Date(e.t || 0).toLocaleString('ja-JP') + '] ' + e.text;
    });
    download('trpg-battle-log-' + timestamp() + '.txt', lines.join('\r\n'), 'text/plain');
  }

  function resetAll() {
    if (!window.confirm('盤面・駒・ログをすべて消去して新しい戦闘を始めますか？（元に戻すで復元できます）')) return;
    var fresh = C.createDefaultState();
    fresh.board = Object.assign({}, state.board);
    replaceState(fresh, '新しい戦闘を開始');
  }


  // ---------- PL同期 (GAS経由ポーリング) ----------
  // KP: 操作のたびにPL表示用データ (秘匿除外済み) をGASへ送る。
  // PL: リンクの部屋コードで数秒ごとに取得し、変化があれば盤面を更新する。
  // 中継先GAS URLは固定 (C.DEFAULT_GAS_URL)。詳細設定で上書きした場合だけそちらを使う。
  // PL側で受け取った状態はこの端末の自動保存には書かない (KPの保存を上書きしないため)。

  var syncPushTimer = null;
  var syncPushInFlight = false;
  var syncPushQueued = false;
  var syncAttackEvent = null; // 次回送信に載せる攻撃演出 (1回だけ)
  var syncPollTimer = null;
  var syncPolling = false;
  var syncLastRevision = 0;
  var syncLastUpdatedAt = null;
  var syncPushFailures = 0;
  var syncRetryTimer = null;
  var syncParams = { room: null, gas: null, roomInvalid: false }; // PLリンクから読んだ同期指定
  var syncEndPending = false; // KP: 送信中の盤面送信が終わったら終了を送る
  var syncSessionEnded = false; // PL: 終了を受信済み (取得を止める)
  var syncIdleStopped = false; // PL: 更新なし30分で自動停止済み (再接続ボタン表示)
  var syncLastChangeAt = 0; // PL: 最後に盤面が更新された時刻 (自動停止判定用)

  /** タイムアウト付きfetch。応答が無いまま固まらないようにする。 */
  function fetchWithTimeout(url, opts) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, C.SYNC_FETCH_TIMEOUT_MS) : null;
    var o = Object.assign({}, opts || {});
    if (controller) o.signal = controller.signal;
    return fetch(url, o).then(function (res) {
      if (timer) clearTimeout(timer);
      return res;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /** 実際に使う中継先URL。詳細設定で上書きされていなければ固定URL。 */
  function effectiveGasUrl() {
    return settings.sync && C.isValidGasUrl(settings.sync.gasUrl)
      ? settings.sync.gasUrl.trim() : C.DEFAULT_GAS_URL;
  }
  function syncConfigured() {
    return !!(settings.sync && C.isValidRoomCode(settings.sync.room));
  }
  function syncPushEnabled() {
    return !isPL() && settings.sync && settings.sync.enabled === true && syncConfigured();
  }
  function plSyncActive() {
    return isPL() && !!(syncParams.room && syncParams.gas);
  }

  function setSyncStatus(text, kind) {
    var pill = byId('sync-status');
    if (!pill) return;
    if (!text) { pill.hidden = true; pill.textContent = ''; return; }
    pill.hidden = false;
    pill.textContent = text;
    pill.className = 'pill pill-sync' + (kind ? ' sync-' + kind : '');
    var note = byId('sync-note');
    if (note && !isPL()) note.textContent = text;
  }

  function renderSyncForm() {
    var url = byId('sync-gas-url');
    if (url) url.value = settings.sync.gasUrl || '';
    var room = byId('sync-room');
    if (room) room.value = settings.sync.room || '';
    var startBtn = byId('btn-sync-start');
    var endBtn = byId('btn-sync-end');
    if (startBtn) startBtn.disabled = settings.sync.enabled === true;
    if (endBtn) endBtn.disabled = settings.sync.enabled !== true;
    if (plSyncActive() && !syncSessionEnded && !syncIdleStopped) setSyncStatus('PL同期: 接続待ち…', 'wait');
    else if (syncPushEnabled()) setSyncStatus('セッション開始中: 部屋 ' + settings.sync.room);
    else if (!isPL() && settings.sync.enabled) setSyncStatus('PL同期: 部屋コードを確認してください', 'wait');
    else if (!isPL()) setSyncStatus(null);
  }

  function scheduleSyncPush() {
    if (!syncPushEnabled()) return;
    clearTimeout(syncPushTimer);
    syncPushTimer = setTimeout(pushSync, 400);
  }

  function pushSync() {
    if (!syncPushEnabled() || syncedStateActive) return;
    if (syncPushInFlight) { syncPushQueued = true; return; }
    var attack = syncAttackEvent;
    var payload = C.buildSyncPayload(state, { attack: attack });
    if (C.syncPayloadChars(payload) > C.SYNC_MAX_PAYLOAD_CHARS) {
      // 大きすぎる場合は送らず、理由を平易に伝える (黙って止まらない)。
      syncAttackEvent = null;
      setSyncStatus('⚠ PL同期: 画像が大きすぎて同期できません', 'error');
      showStatus('⚠ 画像が大きすぎてPL同期できません。背景を外すか、駒画像を小さくしてください。' +
        '（背景画像の埋め込みデータは同期に含まれません。駒画像が多い・大きい場合に起きます）', true, true);
      return;
    }
    syncPushInFlight = true;
    syncAttackEvent = null;
    fetchWithTimeout(effectiveGasUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'save', room: settings.sync.room, data: payload })
    }).then(function (res) { return res.json(); }).then(function (json) {
      if (!json || json.ok !== true) throw new Error('save_failed');
      syncPushFailures = 0;
      setSyncStatus('セッション開始中: 送信済み ' + new Date().toLocaleTimeString('ja-JP'));
    }).catch(function () {
      // 次の操作を待たず、間隔を空けながら自動で再送する (最新盤面を送り直す)。
      syncPushFailures += 1;
      setSyncStatus('⚠ PL同期の送信に失敗しています（自動で再送中 ' + syncPushFailures + '回目）', 'error');
      if (syncPushFailures === 1) {
        showStatus('⚠ PL同期の送信に失敗しています。自動で再送します。通信環境を確認してください。', true, true);
      }
      clearTimeout(syncRetryTimer);
      syncRetryTimer = setTimeout(function () {
        if (syncPushEnabled() && !syncedStateActive) pushSync();
      }, C.syncRetryDelayMs(syncPushFailures));
    }).then(function () {
      syncPushInFlight = false;
      if (syncEndPending) { syncEndPending = false; sendSyncEnd(); return; }
      if (syncPushQueued) { syncPushQueued = false; scheduleSyncPush(); }
    });
  }

  /**
   * KP: セッション終了を部屋へ送る。盤面データは終了フラグで上書きされ、
   * 中継先に残らない。失敗したらセッション開始中のままにして再試行できるようにする。
   */
  function sendSyncEnd() {
    clearTimeout(syncPushTimer);
    clearTimeout(syncRetryTimer);
    syncPushQueued = false;
    syncAttackEvent = null;
    fetchWithTimeout(effectiveGasUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'save', room: settings.sync.room, data: C.buildSyncEndPayload() })
    }).then(function (res) { return res.json(); }).then(function (json) {
      if (!json || json.ok !== true) throw new Error('save_failed');
      settings.sync.enabled = false;
      syncPushFailures = 0;
      saveSettings();
      renderSyncForm();
      setSyncStatus(null);
      var note = byId('sync-note');
      if (note) note.textContent = 'セッションを終了しました。再開するときは「セッション開始」を押してください（同じ部屋コードで再開できます）。';
      showStatus('セッションを終了しました。PL側の盤面表示も終了し、中継先の盤面データは消えました。');
    }).catch(function () {
      renderSyncForm();
      setSyncStatus('⚠ セッション終了の送信に失敗しています', 'error');
      showStatus('⚠ セッション終了を送れませんでした。セッションは開始中のままです。通信環境を確認して、もう一度「セッション終了」を押してください。', true, true);
    });
  }

  function applySyncedPayload(raw) {
    var parsed = C.parseSyncPayload(raw);
    if (!parsed || parsed.ended) return false;
    var prevVisual = captureVisual(state);
    state = parsed.state;
    syncedStateActive = true; // 以後この状態は保存・履歴・操作の対象にしない
    if (ui.selectedId && !C.getPiece(state, ui.selectedId)) ui.selectedId = null;
    queueFx(prevVisual);
    pendingAttack = parsed.attack;
    renderAll();
    applyFx();
    renderBoardSettings();
    return true;
  }

  /** PL: 終了・自動停止などの案内帯を出す/消す。再接続ボタン付き。 */
  function setPlSessionNote(text) {
    var box = byId('pl-session-note');
    var label = byId('pl-session-note-text');
    if (!box || !label) return;
    if (!text) { box.hidden = true; label.textContent = ''; return; }
    label.textContent = text;
    box.hidden = false;
  }

  function pollSync() {
    if (!plSyncActive() || syncSessionEnded || syncIdleStopped) { syncPolling = false; return; }
    syncPolling = true;
    var url = syncParams.gas + '?action=load&room=' + encodeURIComponent(syncParams.room);
    fetchWithTimeout(url).then(function (res) { return res.json(); }).then(function (json) {
      if (!json || json.ok !== true) throw new Error('load_failed');
      if (!json.data) {
        // 部屋が空 = まだセッションが開始されていない (または中継先の作り直し)。
        syncLastRevision = typeof json.revision === 'number' ? json.revision : 0;
        syncLastUpdatedAt = json.updatedAt || null;
        setSyncStatus('PL同期: 接続待ち…（セッションはまだ開始されていません）', 'wait');
        return;
      }
      if (C.isSyncEndPayload(json.data)) {
        // セッション終了。最後の盤面は残したまま案内を重ね、取得を止める (無限同期しない)。
        syncLastRevision = json.revision;
        syncLastUpdatedAt = json.updatedAt || null;
        syncSessionEnded = true;
        setSyncStatus('セッションは終了しました');
        setPlSessionNote('セッションは終了しました。KPが再開したら「再接続」を押してください。');
        showStatus('セッションは終了しました。');
        return;
      }
      if (C.shouldApplySync(syncLastRevision, json.revision, syncLastUpdatedAt, json.updatedAt)) {
        syncLastRevision = json.revision;
        syncLastUpdatedAt = json.updatedAt || null;
        if (applySyncedPayload(json.data)) {
          syncLastChangeAt = Date.now();
          setPlSessionNote(null);
          setSyncStatus('PL同期中: 最終更新 ' + new Date().toLocaleTimeString('ja-JP'));
          return;
        }
      }
      if (syncLastRevision > 0) setSyncStatus('PL同期中: 最終更新 ' + new Date().toLocaleTimeString('ja-JP'));
      else setSyncStatus('PL同期: 接続待ち…（セッションはまだ開始されていません）', 'wait');
    }).catch(function () {
      setSyncStatus('PL同期: 接続待ち…（取得できていません。数秒後に自動で再試行します）', 'wait');
    }).then(function () {
      if (!plSyncActive() || syncSessionEnded) { syncPolling = false; return; }
      // 更新が無いまま開きっぱなしなら間隔を伸ばし、30分で自動停止する。
      var delay = C.syncPollDelayMs(Date.now() - syncLastChangeAt);
      if (delay === null) {
        syncIdleStopped = true;
        syncPolling = false;
        setSyncStatus('PL同期: 自動停止中（30分更新がありませんでした）', 'wait');
        setPlSessionNote('30分間更新がなかったため、自動更新を止めました。続ける場合は「再接続」を押してください。');
        return;
      }
      syncPollTimer = setTimeout(pollSync, delay);
    });
  }

  function stopPlSyncPolling() {
    clearTimeout(syncPollTimer);
    syncPollTimer = null;
    syncPolling = false;
  }

  function startPlSync() {
    syncParams = C.parseSyncParams(window.location.search);
    if (syncParams.roomInvalid && isPL()) {
      var errBox = byId('pl-link-error');
      if (errBox) errBox.hidden = false;
      setSyncStatus('⚠ リンクが正しくありません', 'error');
      showStatus('リンクが正しくありません。KPに新しいリンクをもらってください。', true, true);
      return;
    }
    if (!plSyncActive() || syncPolling || syncSessionEnded || syncIdleStopped) return;
    if (!syncLastChangeAt) syncLastChangeAt = Date.now();
    setSyncStatus('PL同期: 接続待ち…', 'wait');
    pollSync();
  }

  /** PL: 終了・自動停止後の再接続。KPが再開していれば盤面が戻る。 */
  function reconnectPlSync() {
    syncSessionEnded = false;
    syncIdleStopped = false;
    syncLastChangeAt = Date.now();
    setPlSessionNote(null);
    showStatus('再接続しています…');
    startPlSync();
  }

  /** KP: セッション開始。入力を保存し、即座に現在の盤面を送る。 */
  function startSyncSession() {
    if (isPL() || syncedStateActive) return;
    onSyncSettingChangeSilent();
    if (!syncConfigured()) {
      showStatus('PL同期: 部屋コード（6文字以上）を設定してください。', true);
      renderSyncForm();
      return;
    }
    settings.sync.enabled = true;
    saveSettings();
    renderSyncForm();
    showStatus('セッションを開始しました。部屋 ' + settings.sync.room + ' へ送信します。PL同期リンクをPLに渡してください。終わったら「セッション終了」を押してください。');
    pushSync();
  }

  /** KP: セッション終了。確認のうえ、部屋へ終了を送って盤面データを消す。 */
  function endSyncSession() {
    if (isPL() || settings.sync.enabled !== true) return;
    if (!window.confirm('セッションを終了しますか？\nPL側の盤面表示も終了し、中継先の盤面データは消えます。\n（同じ部屋コードでいつでも再開できます）')) return;
    clearTimeout(syncPushTimer);
    clearTimeout(syncRetryTimer);
    syncPushQueued = false;
    setSyncStatus('セッション終了を送信中…', 'wait');
    if (syncPushInFlight) { syncEndPending = true; return; } // 送信中の盤面より後に終了を送る
    sendSyncEnd();
  }

  /** KP: PL同期リンク (PLロック＋部屋コード) を作ってコピーする。 */
  function makePlSyncLink() {
    if (isPL()) return;
    onSyncSettingChangeSilent();
    if (!syncConfigured()) {
      showStatus('先に部屋コードを設定してください。', true);
      return;
    }
    var codeInput = byId('pl-lock-code-sync') || byId('pl-lock-code');
    var code = codeInput ? codeInput.value : '';
    if (code) {
      if (code.length < 4) { showStatus('解除コードは4文字以上にしてください。', true); return; }
      settings.kpCodeHash = C.hashUnlockCode(code);
      saveSettings();
      codeInput.value = '';
    }
    if (!settings.kpCodeHash) {
      showStatus('PL同期リンクには解除コードが必要です。このパネルの「解除コード」欄に入力してから、もう一度押してください。', true);
      return;
    }
    var base = window.location.origin + window.location.pathname;
    var link = C.buildPlSyncLink(base, { lockToken: settings.kpCodeHash, room: settings.sync.room, gas: effectiveGasUrl() });
    var out = byId('pl-sync-link-out');
    if (out) { out.value = link; out.select(); }
    var done = function () {
      showStatus('PL同期リンクをコピーしました。PLはこのリンクを開くだけで、盤面が自動更新されます。');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(done, function () {
        showStatus('リンクを作りました。欄からコピーしてください。');
      });
    } else {
      try { document.execCommand('copy'); done(); }
      catch (e) { showStatus('リンクを作りました。欄からコピーしてください。'); }
    }
    if (!settings.sync.enabled) {
      showStatus('リンクを作りました。送信を始めるには「セッション開始」を押してください。', true);
    }
  }

  function onSyncSettingChangeSilent() {
    var url = byId('sync-gas-url');
    var room = byId('sync-room');
    if (url) settings.sync.gasUrl = url.value.trim();
    if (room) settings.sync.room = room.value.trim();
    saveSettings();
  }


  // ---------- PLロック ----------

  /** 起動時: URLのロック指定 or 前回ロック中ならPL固定にする (再読み込みでも続く)。 */
  function applyInitialView() {
    var decided = C.decideInitialView({
      search: window.location.search,
      storedViewMode: settings.viewMode,
      storedToken: settings.plLockToken
    });
    plLocked = decided.plLocked;
    settings.viewMode = decided.viewMode;
    settings.plLockToken = decided.lockToken;
    if (plLocked) saveSettings();
    if (plLocked) {
      var sel = selectedPiece();
      if (sel && isHiddenFromPL(sel)) ui.selectedId = null;
    }
  }

  /**
   * PL同期で受信した表示用データから、保存済みのKP盤面へ復帰する。
   * 受信データは保存されていないので、KPの秘匿駒・ログはそのまま残っている。
   */
  function restoreKpStateFromStorage() {
    var restored = null;
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) restored = C.normalizeState(JSON.parse(raw));
    } catch (e) { restored = null; }
    state = restored || C.createDefaultState();
    syncedStateActive = false;
    ui.selectedId = null;
    ui.attackFromId = null;
    loadHistory();
  }

  /**
   * KP表示へ入る前の共通処理。受信したPL表示用データのまま操作させない。
   * 復帰してよければ true、やめるなら false。
   */
  function prepareEnterKpView() {
    if (!syncedStateActive) return true;
    var ok = window.confirm('これはPL表示用データです。KPの盤面は別に保存されています。\n' +
      '保存済みのKP盤面に戻ってKP表示にしますか？（PL表示用データは保存されません）');
    if (!ok) return false;
    restoreKpStateFromStorage();
    return true;
  }

  /** PL固定の解除。コードが合ったときだけKP表示に戻る。 */
  function unlockPlLock() {
    if (!plLocked) return;
    var code = window.prompt('KP用の解除コードを入力してください。');
    if (code === null) return;
    if (!C.verifyUnlockCode(code, settings.plLockToken)) {
      showStatus('コードが違います。PL表示のままです。', true);
      return;
    }
    if (!prepareEnterKpView()) {
      showStatus('PL表示のままです。KP盤面は保存されたまま残っています。');
      return;
    }
    plLocked = false;
    settings.plLockToken = null;
    settings.viewMode = 'KP';
    saveSettings();
    stopPlSyncPolling();
    try {
      window.history.replaceState(null, '', window.location.pathname);
    } catch (e) { /* URL書き換え不可でも解除自体は有効 */ }
    renderAll();
    renderSyncForm();
    showStatus('PL固定を解除しました（KP表示）。保存済みのKP盤面に戻っています。');
    if (syncPushEnabled()) pushSync();
  }

  /** KPが解除コードを設定し、PL用リンクを作ってコピーする。リンクにコードは含めない。 */
  function makePlLink() {
    if (isPL()) return;
    var input = byId('pl-lock-code');
    var code = input ? input.value : '';
    if (code) {
      if (code.length < 4) {
        showStatus('解除コードは4文字以上にしてください。', true);
        return;
      }
      settings.kpCodeHash = C.hashUnlockCode(code);
      saveSettings();
      input.value = '';
    }
    if (!settings.kpCodeHash) {
      showStatus('先に解除コード（4文字以上）を入力してください。', true);
      return;
    }
    var base = window.location.origin + window.location.pathname;
    var link = base + '?view=pl&lock=' + settings.kpCodeHash;
    var out = byId('pl-link-out');
    if (out) { out.value = link; out.select(); }
    var done = function () {
      showStatus('PL用リンクをコピーしました。このリンクで開くとPL表示に固定されます。');
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(done, function () {
        showStatus('リンクを作りました。下の欄からコピーしてください。');
      });
    } else {
      try { document.execCommand('copy'); done(); }
      catch (e) { showStatus('リンクを作りました。下の欄からコピーしてください。'); }
    }
  }

  // ---------- 初期化 ----------

  function isTypingTarget(t) {
    if (!t) return false;
    if (t.tagName === 'INPUT') return !/^(checkbox|radio|button|submit|file)$/.test(t.type);
    return t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable;
  }

  function bind() {
    on('btn-phase-advance', 'click', nextTurn);
    on('phase-mode-toggle', 'change', function (e) {
      commit(function () {
        C.setPhaseMode(state, !!e.target.checked);
        C.addLog(state, 'turn', e.target.checked ? 'フェーズ制オン（移動3マス→行動1回→次のキャラ）' : 'フェーズ制オフ（自由操作モード）');
      });
      var cur = C.currentActor(state);
      if (cur) selectPiece(cur.id);
      showStatus(e.target.checked ? 'フェーズ制オン: ①移動（3マス）→ ②行動（1回）→ 次のキャラ' : '自由操作モード: 誰でもいつでも移動・攻撃できます');
    });
    byId('btn-undo').addEventListener('click', undo);
    on('btn-redo', 'click', redo);
    on('btn-backup-restore', 'click', restoreBackup);
    on('move-free', 'change', function (e) {
      settings.freeMove = !!e.target.checked;
      saveSettings();
      showStatus(settings.freeMove ? '移動制限なし: ドラッグで範囲外にも置けます' : '移動制限あり: ドラッグも移動範囲内までです');
    });
    on('btn-undo-float', 'click', undo);
    on('move-radius', 'change', function (e) {
      settings.moveRadius = C.toInt(e.target.value, 3, 1, 30);
      e.target.value = settings.moveRadius;
      saveSettings();
      renderMoveLayer();
    });
    byId('btn-save-json').addEventListener('click', exportJson);
    byId('btn-load-json').addEventListener('click', function () { byId('file-json').click(); });
    byId('file-json').addEventListener('change', importJsonFile);
    byId('btn-view-toggle').addEventListener('click', function () {
      if (plLocked) return; // ロック中は切り替えUI自体を出していない (念のための二重防御)
      if (isPL()) {
        // 画面共有中に誤って秘匿を映さないよう、KPへ戻る操作には歯止めをかける。
        // コード設定済みならコード入力、未設定なら確認ダイアログ。
        if (settings.kpCodeHash) {
          var code = window.prompt('KP表示に戻ります。解除コードを入力してください。');
          if (code === null) return;
          if (!C.verifyUnlockCode(code, settings.kpCodeHash)) {
            showStatus('コードが違います。PL表示のままです。', true);
            return;
          }
        } else if (!window.confirm('KP表示に戻ります。隠蔽・マスク下の駒やログが見えるようになります。画面共有中ではありませんか？')) {
          return;
        }
      }
      if (isPL() && !prepareEnterKpView()) return;
      settings.viewMode = isPL() ? 'KP' : 'PL';
      saveSettings();
      if (isPL()) startPlSync(); // PL表示に戻したら同期取得を再開する
      else stopPlSyncPolling();
      var sel = selectedPiece();
      if (isPL() && sel && isHiddenFromPL(sel)) ui.selectedId = null;
      renderAll();
      // KPで操作した直後にPL表示へ切り替えたら、直近の更新をPL向けに再生する
      // (秘匿駒の移動・数値・攻撃は applyFx 側で除外される)
      if (isPL() && lastFx && Date.now() - lastFx.at < 15000) {
        pendingFx = lastFx.fx;
        pendingAttack = lastFx.attack;
        applyFx();
      }
      showStatus(isPL() ? 'PL表示: 閲覧専用です。隠蔽・マスク下・除外中の駒とログは表示されません'
        : 'KP表示: マスクは半透明で表示されます');
    });
    on('btn-unlock', 'click', unlockPlLock);
    on('ed-attack', 'click', startAttack);
    on('ed-attack-cancel', 'click', function () { cancelAttack(); });
    on('anim-toggle', 'change', function (e) {
      settings.animations = !!e.target.checked;
      saveSettings();
      renderTopbar();
      showStatus(settings.animations ? 'アニメーション: オン（移動スライド・攻撃演出）' : 'アニメーション: オフ');
    });
    on('btn-pl-link', 'click', makePlLink);
    on('btn-sync-start', 'click', startSyncSession);
    on('btn-sync-end', 'click', endSyncSession);
    on('btn-pl-reconnect', 'click', reconnectPlSync);
    on('sync-gas-url', 'change', onSyncSettingChangeSilent);
    on('sync-room', 'change', onSyncSettingChangeSilent);
    on('btn-sync-room-gen', 'click', function () {
      var room = byId('sync-room');
      if (room) room.value = C.genRoomCode();
      onSyncSettingChangeSilent();
      showStatus('部屋コードを生成しました。「セッション開始」を押すと送信が始まります。');
    });
    on('btn-pl-sync-link', 'click', makePlSyncLink);

    var board = byId('board');
    board.addEventListener('pointerdown', onBoardPointerDown);
    board.addEventListener('pointermove', onBoardPointerMove);
    board.addEventListener('pointerup', onBoardPointerUp);
    board.addEventListener('pointercancel', onBoardPointerUp);

    byId('toolbar').addEventListener('change', function (e) {
      if (e.target.name === 'tool') onToolChange(e);
      else if (/^range-/.test(e.target.id)) onRangeChange();
    });
    byId('btn-mask-fill').addEventListener('click', fillMasks);
    byId('btn-mask-clear').addEventListener('click', function () { clearList('masks', 'マスクを全消去'); });
    byId('btn-warn-clear').addEventListener('click', function () { clearList('warnings', '予告範囲を全消去'); });

    byId('btn-sort-dex').addEventListener('click', function () {
      if (state.order.length > 1 &&
          !window.confirm('行動順をDEX順に並べ替えますか？（手動の並びは失われます。元に戻すで復元できます）')) return;
      commit(function () {
        var before = state.order.join('|') + '#' + state.currentIndex;
        C.sortOrderByDex(state);
        if (before === state.order.join('|') + '#' + state.currentIndex) return false;
        C.addLog(state, 'order', '行動順をDEX順に並べ替え');
      });
    });
    byId('btn-new-round').addEventListener('click', newRound);
    byId('order-list').addEventListener('click', onOrderClick);

    byId('add-form').addEventListener('submit', onAddPiece);
    byId('btn-ccfolia-import').addEventListener('click', onImportCcfolia);
    on('ccfolia-json', 'input', clearImportResult);
    var editor = byId('editor');
    editor.addEventListener('submit', function (e) { e.preventDefault(); });
    editor.addEventListener('change', onEditorChange);
    editor.addEventListener('click', onStatButton);
    byId('ed-image-file').addEventListener('change', onPieceImageFile);
    byId('ed-image-clear').addEventListener('click', function () {
      editSelected(function (p) {
        if (!p.image) return false;
        p.image = '';
        C.addLog(state, 'stat', '駒画像を解除: ' + p.name);
        return true;
      });
    });
    byId('ed-delete').addEventListener('click', deleteSelected);
    on('ed-exclude', 'click', toggleExcludeSelected);
    byId('ed-set-active').addEventListener('click', setSelectedActive);

    byId('btn-d100').addEventListener('click', function () { roll('1D100'); });
    byId('btn-roll').addEventListener('click', function () { roll(byId('dice-expr').value); });
    byId('dice-expr').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); roll(byId('dice-expr').value); }
    });
    document.querySelector('.quick-dice').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-dice]');
      if (b) roll(b.dataset.dice);
    });

    byId('btn-log-export').addEventListener('click', exportLogText);
    byId('btn-log-clear').addEventListener('click', function () {
      if (!state.log.length) return;
      if (!window.confirm('ログをすべて消去しますか？（元に戻すで復元できます）')) return;
      commit(function () { state.log = []; });
    });

    byId('board-form').addEventListener('submit', onBoardForm);
    byId('btn-bg-apply').addEventListener('click', applyBgUrl);
    byId('cfg-bg-file').addEventListener('change', onBgFile);
    byId('btn-bg-clear').addEventListener('click', clearBg);
    byId('btn-reset-all').addEventListener('click', resetAll);

    on('btn-skill-check', 'click', skillCheck);
    on('btn-log-export-json', 'click', exportLogJson);
    on('btn-wall-clear', 'click', function () { clearList('walls', '壁を全消去'); });
    on('down-skip', 'change', function (e) {
      commit(function () {
        state.downSkip = !!e.target.checked;
        C.addLog(state, 'order', 'HP0の順送り: ' + (state.downSkip ? '行動不能として飛ばす' : '飛ばさない'));
      });
    });
    on('btn-zoom-fit', 'click', zoomFit);
    on('btn-zoom-100', 'click', function () { setZoom(1); });
    on('btn-zoom-in', 'click', function () { setZoom(ui.zoom * 1.25); });
    on('btn-zoom-out', 'click', function () { setZoom(ui.zoom / 1.25); });
    ['cfg-bg-scale', 'cfg-bg-x', 'cfg-bg-y'].forEach(function (id) {
      on(id, 'input', function (e) {
        if (syncedStateActive) return;
        var v = parseInt(e.target.value, 10) || 0;
        if (id === 'cfg-bg-scale') { state.board.bgScale = v; byId('bg-scale-label').textContent = v + '%'; }
        if (id === 'cfg-bg-x') state.board.bgX = v;
        if (id === 'cfg-bg-y') state.board.bgY = v;
        renderBoard(); scheduleSave();
      });
    });
    on('btn-bg-reset', 'click', function () {
      commit(function () {
        state.board.bgScale = 100; state.board.bgX = 0; state.board.bgY = 0;
        C.addLog(state, 'board', '背景位置をリセット');
      });
      renderBoardSettings();
    });
    on('ed-status-preset', 'change', function (e) {
      if (e.target.value) byId('ed-status-name').value = e.target.value;
    });
    on('ed-status-add', 'click', function () {
      var name = byId('ed-status-name').value.trim().slice(0, 20);
      if (!name) { showStatus('状態名を入力してください', true); return; }
      var chk = C.phaseActionCheck(state);
      if (!chk.ok) { showStatus(phaseReasonText(chk.reason), true); return; }
      var roundsRaw = byId('ed-status-rounds').value;
      var rounds = roundsRaw === '' ? null : C.toInt(roundsRaw, 1, 1, 999);
      var turnInfo = null;
      editSelected(function (p) {
        p.statuses = (p.statuses || []).filter(function (st) { return st.name !== name; });
        p.statuses.push({ name: name, rounds: rounds });
        C.addLog(state, 'stat', '状態付与: ' + p.name + '「' + name + '」' + (rounds ? '（' + rounds + 'ラウンド）' : ''));
        var spent = C.spendActionPoint(state);
        if (spent.turn) { turnInfo = spent.turn; logTurn(spent.turn); }
        return true;
      });
      byId('ed-status-name').value = ''; byId('ed-status-rounds').value = '';
      if (turnInfo) {
        var cur = C.currentActor(state);
        if (cur) selectPiece(cur.id);
        showStatus('状態を付けました。次は ' + pieceName(cur) + ' の移動フェーズです');
      }
    });
    on('ed-status-list', 'click', function (e) {
      var btn = e.target.closest('button[data-status-index]');
      if (!btn) return;
      var idx = parseInt(btn.dataset.statusIndex, 10);
      editSelected(function (p) {
        if (!p.statuses || !p.statuses[idx]) return false;
        var removed = p.statuses.splice(idx, 1)[0];
        C.addLog(state, 'stat', '状態解除: ' + p.name + '「' + removed.name + '」');
        return true;
      });
    });
    on('btn-sample', 'click', loadSample);
    on('btn-sample-empty', 'click', loadSample);
    on('btn-add-empty', 'click', function () {
      var nameInput = byId('add-name');
      if (nameInput) {
        nameInput.scrollIntoView({ block: 'center', behavior: 'smooth' });
        nameInput.focus();
      }
    });
    var quickBar = byId('quick-bar');
    if (quickBar) quickBar.addEventListener('click', function (e) {
      if (isPL()) return;
      var statBtn = e.target.closest('button[data-qb-stat]');
      if (statBtn) {
        var key = statBtn.dataset.qbStat;
        var delta = parseInt(statBtn.dataset.qbDelta, 10);
        editSelected(function (p) {
          var r = C.adjustStat(p, key, delta);
          if (!r) return false;
          C.addLog(state, 'stat', '数値変更: ' + p.name + ' ' + STAT_LABEL[key] + ' ' + r.old + ' → ' + r.value);
          return true;
        }, 'stat:' + ui.selectedId + ':' + key);
        return;
      }
      if (e.target.closest('#qb-attack')) startAttack();
      else if (e.target.closest('#qb-active')) setSelectedActive();
      else if (e.target.closest('#qb-close')) selectPiece(null);
      else if (e.target.closest('#qb-status')) {
        var panel = byId('editor-panel');
        if (panel) { panel.open = true; panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
        var nameInput = byId('ed-status-name');
        if (nameInput) nameInput.focus();
      }
    });
    // ピンチズーム: 2本指で盤面を拡大縮小 (駒ドラッグ中は開始しない)
    var wrap = byId('board-wrap');
    var pointers = {};
    wrap.addEventListener('pointerdown', function (e) {
      pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
      var ids = Object.keys(pointers);
      if (ids.length === 2) {
        var a = pointers[ids[0]], b = pointers[ids[1]];
        ui.pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: ui.zoom };
        if (ui.drag) { ui.drag = null; renderBoard(); }
        ui.stroke = null;
      }
    });
    wrap.addEventListener('pointermove', function (e) {
      if (!pointers[e.pointerId]) return;
      pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
      var ids = Object.keys(pointers);
      if (ui.pinch && ids.length === 2) {
        var a = pointers[ids[0]], b = pointers[ids[1]];
        var dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (ui.pinch.dist > 0) setZoom(ui.pinch.zoom * dist / ui.pinch.dist);
      }
    });
    ['pointerup', 'pointercancel'].forEach(function (type) {
      wrap.addEventListener(type, function (e) {
        delete pointers[e.pointerId];
        if (Object.keys(pointers).length < 2) ui.pinch = null;
      });
    });

    document.addEventListener('keydown', function (e) {
      var action = C.shortcutAction(e, {
        isPL: isPL(),
        isTyping: isTypingTarget(e.target),
        hasSelection: !!selectedPiece(),
        attackMode: !!ui.attackFromId
      });
      if (!action) return;
      if (action === 'cancel') {
        if (ui.attackFromId) cancelAttack();
        else selectPiece(null);
        return;
      }
      e.preventDefault();
      if (action === 'next') nextTurn();
      else if (action === 'attack') startAttack();
      else if (action === 'undo') undo();
      else if (action === 'redo') redo();
      else if (action.indexOf('move:') === 0) {
        var p = selectedPiece();
        if (!p) return;
        var d = action.slice(5).split(',');
        var to = { x: p.x + parseInt(d[0], 10), y: p.y + parseInt(d[1], 10) };
        if (settings.freeMove || canMoveNow(p, to, false)) commitMove(p.id, to.x, to.y);
        else showStatus(phase().mode === 'phase' ? phaseReasonText(C.phaseMoveCheck(state, p, to).reason)
          : 'そこへは移動できません（壁・盤面外・移動範囲外）', true);
      }
    });
    window.addEventListener('beforeunload', function () { if (!syncedStateActive) saveLocal(); });
  }

  var TAB_HEARTBEAT_KEY = 'trpg-battle-tab-heartbeat-v1';
  var otherTabLastSeen = 0;
  var otherTabWarned = false;
  function warnOtherTab() {
    otherTabLastSeen = Date.now();
    var box = byId('tab-warning');
    if (box) box.hidden = false;
    if (!otherTabWarned) {
      otherTabWarned = true;
      showStatus('⚠ 別のタブでもこのページが開いています。両方で操作すると保存が上書きし合うため、片方を閉じてください。', true, true);
    }
  }
  function clearOtherTabWarning() {
    var box = byId('tab-warning');
    if (box) box.hidden = true;
    otherTabWarned = false;
    otherTabLastSeen = 0;
  }
  function tabHeartbeat() {
    if (isPL() || syncedStateActive) return;
    try {
      var raw = localStorage.getItem(TAB_HEARTBEAT_KEY);
      var other = raw ? JSON.parse(raw) : null;
      if (other && other.id !== tabId && Date.now() - other.t < 12000) warnOtherTab();
      else if (otherTabWarned && Date.now() - otherTabLastSeen >= 12000) clearOtherTabWarning();
      localStorage.setItem(TAB_HEARTBEAT_KEY, JSON.stringify({ id: tabId, t: Date.now() }));
    } catch (e) { /* 検知できなくても動作は続ける */ }
  }
  function watchOtherTabs() {
    tabHeartbeat();
    tabHeartbeatTimer = setInterval(tabHeartbeat, 5000);
    window.addEventListener('storage', function (e) {
      if (isPL() || syncedStateActive) return;
      if (e.key === STORAGE_KEY && e.newValue) warnOtherTab();
      if (e.key === TAB_HEARTBEAT_KEY && e.newValue) {
        try {
          var other = JSON.parse(e.newValue);
          if (other && other.id !== tabId) warnOtherTab();
        } catch (err) { /* 無視 */ }
      }
    });
  }

  function init() {
    var restored = loadLocal();
    applyInitialView();
    if (!isPL() && !C.isValidRoomCode(settings.sync.room)) {
      settings.sync.room = C.genRoomCode();
      saveSettings();
    }
    loadHistory();
    bind();
    renderSettingsForm();
    renderBackupOptions();
    renderAll();
    if (!isPL() && state.pieces.length === 0) {
      var guide = byId('guide-panel');
      if (guide) guide.open = true;
    }
    watchOtherTabs();
    startPlSync();
    if (syncPushEnabled()) pushSync();
    if (checkVersion() && restored && !plSyncActive()) showStatus('前回の戦闘を自動保存から再開しました');
    document.body.dataset.ready = 'true';
  }

  init();
})();
