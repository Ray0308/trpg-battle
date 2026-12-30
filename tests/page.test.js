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

test('PL同期: パネル・状態表示・ガイド・GASコードの導線がある', () => {
  for (const id of ['sync-panel', 'sync-gas-url', 'sync-room', 'btn-sync-start', 'btn-sync-end',
    'btn-sync-room-gen', 'btn-pl-sync-link', 'pl-sync-link-out', 'sync-status', 'sync-note',
    'pl-session-note', 'btn-pl-reconnect']) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  assert.ok(html.includes('PL同期（PLの端末に自動反映）'));
  assert.ok(html.includes('gas/battle-sync.gs'));
  // GAS URLは固定済み: 入力欄は詳細設定の折りたたみ内、設置手順は初期表示に出さない
  assert.ok(html.includes('詳細設定（通常は触らなくてOK）'));
  assert.ok(!html.includes('sync-steps'), '設置手順リストは撤去');
  assert.ok(read('battle-core.js').includes('DEFAULT_GAS_URL'));
  assert.ok(fs.existsSync(path.join(ROOT, 'gas', 'battle-sync.gs')));
  // KP送信・PLポーリング・失敗警告・接続待ち
  assert.ok(appJs.includes('C.buildSyncPayload(state'));
  assert.ok(appJs.includes('scheduleSyncPush'));
  assert.ok(appJs.includes('C.syncPollDelayMs'), 'PLポーリング間隔と自動停止');
  assert.ok(appJs.includes('接続待ち'));
  assert.ok(appJs.includes('送信に失敗'));
  // PLで受け取った状態を自動保存に書かない
  assert.ok(appJs.includes('if (!syncedStateActive) saveLocal()'));
  assert.ok(appJs.includes('syncedStateActive = true'), '受信状態を保存対象外として印付け');
  assert.ok(appJs.includes('restoreKpStateFromStorage'), '解除時にKP盤面へ復帰');
  assert.ok(html.includes('id="pl-lock-code-sync"'), '同期パネル内に解除コード欄');
  assert.ok(html.includes('id="pl-link-error"'), '壊れたPLリンクの明示');
  assert.ok(html.includes('リンクが正しくありません。KPに新しいリンクをもらってください'));
  assert.ok(html.includes('id="tab-warning"'), '2タブ警告');
  assert.ok(appJs.includes('fetchWithTimeout'), 'fetchタイムアウト');
  assert.ok(appJs.includes('syncRetryDelayMs'), '送信失敗の自動再送');
  // セッション開始/終了の明示化: 終了送信・PL終了受信・再接続
  assert.ok(html.includes('セッション開始（同期ON）'));
  assert.ok(html.includes('セッション終了'));
  assert.ok(appJs.includes('C.buildSyncEndPayload()'), '終了ペイロード送信');
  assert.ok(appJs.includes('C.isSyncEndPayload(json.data)'), 'PL終了受信');
  assert.ok(appJs.includes('セッションは終了しました'));
  assert.ok(appJs.includes('reconnectPlSync'), 'PL再接続');
  assert.ok(appJs.includes('PL側の盤面表示も終了し'), '終了時の確認ダイアログ');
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
  for (const f of ['app.js', 'battle-core.js']) {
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

test('PL表示は閲覧専用: 編集・ダイス・ログ・操作ボタンが kp-only で隠れる', () => {
  assert.match(html, /<details class="panel kp-only" open id="editor-panel">/);
  assert.match(html, /<details class="panel kp-only" open>\s*<summary>ダイス<\/summary>/);
  assert.match(html, /<details class="panel kp-only" open>\s*<summary>ログ<\/summary>/);
  for (const id of ['btn-phase-advance', 'btn-undo', 'btn-redo', 'btn-save-json', 'btn-load-json', 'btn-undo-float']) {
    assert.match(html, new RegExp('class="[^"]*kp-only[^"]*" id="' + id + '"'), id);
  }
  // 状態変更の入口 commit と undo/redo/ダイスが PL で止まる
  assert.match(appJs, /function commit\(mutate, opts\) \{\s*if \(syncedStateActive\)/);
  assert.match(appJs, /function undo\(\) \{\s*if \(isPL\(\) \|\| syncedStateActive\) return;/);
  assert.match(appJs, /function redo\(\) \{\s*if \(isPL\(\) \|\| syncedStateActive\) return;/);
  assert.ok(!html.includes('id="btn-next"'), 'フェーズ進行ボタンは一本化（上部バー側なし）');
  assert.match(appJs, /function roll\(expr\) \{\s*if \(isPL\(\)\) return;/);
  // ログ本文を PL の DOM に残さない
  assert.match(appJs, /if \(isPL\(\)\) \{\s*\/\/ PL表示ではログ本文をDOMにも残さない/);
});

test('秘匿: 隠蔽駒はPLの盤面・行動順・上部バーに出ない', () => {
  assert.match(appJs, /return isPL\(\) && C\.isSecretFromPL\(state, p\);/);
  assert.match(appJs, /if \(isHiddenFromPL\(p\)\) return;/); // 盤面・行動順の両方
  assert.match(appJs, /C\.plVisibleName\(state, cur\)/);
  assert.match(appJs, /C\.plVisibleName\(state, next\)/);
});

test('ドラッグ移動も移動範囲内まで（Shift／移動制限なしが逃げ道）', () => {
  assert.match(html, /id="move-free"/);
  assert.match(appJs, /!canMoveNow\(origin, t,/);
  assert.match(appJs, /settings\.freeMove/);
  assert.match(appJs, /e\.shiftKey/);
  assert.match(css, /\.drop-indicator\.out-range \{/);
});

test('破壊的操作に確認ダイアログがある', () => {
  for (const re of [
    /盤面全体をマスクしますか/,
    /text \+ 'しますか？（元に戻すで復元できます）'/,
    /ラウンドを更新しますか/,
    /行動順をDEX順に並べ替えますか/,
    /で上書きしますか？（元に戻すで読込前に戻せます）/
  ]) assert.match(appJs, re, String(re));
});

test('世代バックアップと復元導線、保存失敗の常時警告', () => {
  assert.match(html, /id="backup-select"/);
  assert.match(html, /id="btn-backup-restore"/);
  assert.match(appJs, /C\.pushBackup\(list, \{ t: now, json: json \}, BACKUP_LIMIT\)/);
  assert.match(appJs, /function restoreBackup\(\)/);
  assert.match(appJs, /自動保存に失敗しています[\s\S]{0,120}true, true\)/);
});

test('Undo/Redo: ボタン・ショートカット・履歴の永続化・連続操作の集約', () => {
  assert.match(html, /id="btn-redo"/);
  assert.match(appJs, /new C\.History\(100\)/);
  assert.match(appJs, /action === 'redo'/); // Ctrl+Shift+Z/Y は core の shortcutAction で判定
  assert.match(appJs, /function persistHistory\(\)/);
  assert.match(appJs, /function loadHistory\(\)/);
  assert.match(appJs, /coalesceKey/);
});

test('PLロック: 固定中は切り替えUIが出ず、解除とリンク作成の導線がある', () => {
  assert.match(html, /id="pl-lock-badge"/);
  assert.match(html, /id="btn-unlock"/);
  assert.match(html, /id="pl-lock-code"/);
  assert.match(html, /id="btn-pl-link"/);
  assert.match(html, /id="pl-link-out"/);
  // PL用リンク作成パネルはKP専用 (PL表示では出ない)
  const panel = html.slice(html.indexOf('PL用リンク（PL表示に固定）') - 200, html.indexOf('id="pl-link-out"'));
  assert.match(panel, /class="panel kp-only"/);
  // ロック中は切り替えボタン自体を消す
  assert.match(css, /body\.pl-locked #btn-view-toggle \{ display: none !important; \}/);
  assert.match(appJs, /classList\.toggle\('pl-locked', plLocked\)/);
  // 起動時の固定判定・解除・誤コード拒否
  assert.match(appJs, /C\.decideInitialView\(/);
  assert.match(appJs, /function unlockPlLock\(\)/);
  assert.match(appJs, /C\.verifyUnlockCode\(code, settings\.plLockToken\)/);
  assert.match(appJs, /コードが違います。PL表示のままです/);
  // リンク作成: コードではなく照合値だけをURLに入れる
  assert.match(appJs, /'\?view=pl&lock=' \+ settings\.kpCodeHash/);
  assert.doesNotMatch(appJs, /lock=' \+ code/);
  // PL→KP復帰の歯止め (コード設定済みはコード、未設定は確認)
  assert.match(appJs, /KP表示に戻ります。解除コードを入力してください/);
  assert.match(appJs, /画面共有中ではありませんか？/);
});

test('アニメーション: 移動スライド・攻撃演出・トグルの導線がある', () => {
  assert.match(html, /id="anim-toggle"/);
  assert.match(html, /id="fx-layer"/);
  assert.match(html, /id="round-banner"/);
  assert.match(html, /id="ed-attack"/);
  assert.match(html, /id="ed-attack-dmg"/);
  assert.match(html, /id="ed-attack-cancel"/);
  // 攻撃UIはKP専用パネル内 (PL表示では出ない)
  const editor = html.slice(html.indexOf('id="editor-panel"') - 100, html.indexOf('id="ed-set-active"'));
  assert.match(editor, /class="panel kp-only"/);
  assert.match(editor, /attack-row kp-only/);
  // 差分検知→描画後再生、ドラッグ確定では二重スライドしない
  assert.match(appJs, /C\.diffForAnimation\(prevVisual, captureVisual\(state\)\)/);
  assert.match(appJs, /function applyFx\(\)/);
  assert.match(appJs, /suppressSlideIds\[d\.id\] = true/);
  assert.match(appJs, /C\.slideDurationMs\(m\.from, m\.to\)/);
  // PLでは秘匿駒の移動・数値・攻撃演出を出さない (敵の数値も出さない)
  assert.match(appJs, /isPL\(\) && \(m\.secretBefore \|\| m\.secretAfter\)/);
  assert.match(appJs, /isPL\(\) && c\.faction === '敵'/);
  assert.match(appJs, /isPL\(\) && \(isHiddenFromPL\(from\) \|\| isHiddenFromPL\(to\)\)/);
  // 攻撃: 対象選択→ダメージ適用＋ログ、Escで中止
  assert.match(appJs, /function startAttack\(\)/);
  assert.match(appJs, /function doAttack\(targetId\)/);
  assert.match(appJs, /'攻撃: ' \+ from\.name/);
  assert.match(appJs, /C\.shortcutAction\(e,/); // Esc中止はショートカット判定経由
  // オフ設定と reduced-motion
  assert.match(appJs, /C\.animationsEnabled\(settings\.animations, reduced\)/);
  assert.match(appJs, /prefers-reduced-motion: reduce/);
  assert.match(css, /body\.anim-off/);
  // 演出CSS: スライド・斬撃・被弾・ポップ・バナー。演出レイヤーはマスクの下
  assert.match(css, /\.piece\.sliding/);
  assert.match(css, /@keyframes fx-slash/);
  assert.match(css, /@keyframes fx-hit/);
  assert.match(css, /@keyframes fx-pop/);
  assert.match(css, /@keyframes fx-banner/);
  assert.match(css, /#fx-layer \{ z-index: 4/);
  assert.match(css, /#mask-layer \{ z-index: 5; \}/);
  assert.match(css, /\.hpbar i \{ transition: width/);
  // 駒ラベルは頭3文字 (見切れ防止)、フルネームは title/aria-label と行動順・編集欄
  assert.match(appJs, /C\.pieceLabel\(p\.name\)/);
  assert.doesNotMatch(appJs, /'piece-name', p\.name/);
});

test('残課題: 状態・技能判定・ズーム・MOV・壁・背景調整・ログJSONの導線がある', () => {
  for (const id of ['ed-status-add','ed-status-list','btn-skill-check','skill-value','skill-bonus',
    'btn-zoom-fit','btn-zoom-100','ed-mov','ed-size','ed-facing','down-skip','ccfolia-mode',
    'btn-log-export-json','cfg-bg-scale','cfg-bg-x','cfg-bg-y','btn-wall-clear','wall-layer']) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  assert.match(html, /value="wall"/);
  assert.match(appJs, /C\.rollSkillCheck/);
  assert.match(appJs, /C\.reachableCells/);
  assert.match(appJs, /ui\.pinch/);
  assert.match(appJs, /mergeImportedPiece/);
  assert.match(appJs, /delayTurn/);
});

test('使用感向上: ガイド・サンプル・クイックバー・ショートカット導線', () => {
  for (const id of ['guide-panel', 'btn-sample', 'quick-bar', 'qb-name', 'qb-stats', 'qb-attack', 'qb-status', 'qb-active', 'qb-close']) {
    assert.ok(html.includes('id="' + id + '"'), id + ' が index.html にある');
  }
  assert.ok(html.includes('サンプル戦闘を読み込む'));
  assert.ok(html.includes('キーボード（PC）'));
  assert.ok(html.includes('data-qb-delta="-5"') && html.includes('data-qb-delta="5"'));
  assert.ok(html.includes('data-delta="-5"') && html.includes('data-delta="5"'), '編集欄にも±5');
  // クイックバーは kp-only で、PLではCSSでも消える
  assert.ok(/class="quick-bar kp-only"/.test(html));
  assert.ok(css.includes('body.mode-pl .quick-bar'));
  // アプリ側: サンプル読込は確認付き、ショートカットは core 判定経由
  assert.ok(appJs.includes('createSampleState'));
  assert.ok(appJs.includes('現在の盤面をサンプル戦闘で上書きしますか'));
  assert.ok(appJs.includes('C.shortcutAction'));
  assert.ok(appJs.includes('isTyping: isTypingTarget(e.target)'));
  assert.ok(appJs.includes('renderQuickBar'));
});

test('フェーズ制: フェーズバー・進行ボタン・ガイドのサイクル表示', () => {
  for (const id of ['phase-bar', 'phase-title', 'phase-detail', 'btn-phase-advance', 'phase-mode-toggle']) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  assert.ok(html.includes('① 移動フェーズ') || html.includes('移動フェーズ'));
  assert.ok(html.includes('移動を終える'));
  assert.ok(html.includes('行動を終える'));
  assert.ok(html.includes('基本の流れ（フェーズ制）'));
  assert.ok(appJs.includes('C.advancePhase(state)'));
  assert.ok(appJs.includes('C.phaseMoveCheck'));
  assert.ok(appJs.includes('C.spendActionPoint(state)'));
  assert.ok(appJs.includes('renderPhaseBar'));
  // PLではフェーズは見えるが進行ボタン・トグルは出ない
  assert.ok(/class="btn btn-primary btn-phase kp-only"/.test(html));
  assert.ok(css.includes('body.mode-pl .phase-bar .kp-only'));
  assert.ok(css.includes('.phase-bar'));
});

test('KP向け操作マニュアル howto.html があり、戦闘ページから新規タブで開ける', () => {
  const howtoPath = path.join(ROOT, 'howto.html');
  assert.ok(fs.existsSync(howtoPath), 'howto.html が存在する');
  const howto = read('howto.html');
  // 上部バーとガイドパネルの両方からリンク、新規タブ
  const links = [...html.matchAll(/<a[^>]*href="howto\.html"[^>]*>/g)];
  assert.ok(links.length >= 2, 'howto.html へのリンクが2か所以上');
  links.forEach((m) => assert.match(m[0], /target="_blank"/));
  assert.match(html, /class="btn btn-howto kp-only" href="howto\.html"/);
  assert.ok(css.includes('.btn-howto'));
  // 目次と主要セクション
  for (const id of ['sample', 'flow', 'attack', 'pieces', 'secret', 'sync', 'save', 'trouble', 'keys']) {
    assert.ok(howto.includes('id="' + id + '"'), id);
    assert.ok(howto.includes('href="#' + id + '"'), '目次リンク ' + id);
  }
  for (const word of ['サンプル戦闘', '移動フェーズ', '行動フェーズ', 'いあキャラ', 'PL同期', '接続待ち', 'キーボードショートカット']) {
    assert.ok(howto.includes(word), word);
  }
  // 戦闘ページへ戻るリンク、外部依存なし、レスポンシブ
  assert.ok(howto.includes('href="index.html"'));
  assert.doesNotMatch(howto, /(?:src|href)="(?:https?:)?\/\//i);
  assert.match(howto, /name="viewport"/);
  assert.match(howto, /@media \(max-width:640px\)/);
});

test('駒0体の空状態案内とフェーズバー文言がある', () => {
  assert.ok(html.includes('id="board-empty"'));
  assert.ok(html.includes('id="btn-sample-empty"'));
  assert.ok(html.includes('id="btn-add-empty"'));
  assert.ok(appJs.includes('まず駒を追加するかサンプルを読み込んでください'));
  assert.ok(appJs.includes("guide.open = true"), '駒0体でガイド自動オープン');
  assert.ok(appJs.includes('HP0・行動不能'), '行動中HP0の案内');
  assert.ok(!appJs.includes("detail.textContent = '駒を追加してください'"), 'HP0時に駒追加と誤案内しない');
});

test('ツールバーのモードボタンにtitleがあり、ガイド表記が実表示と一致する', () => {
  for (const v of ['move', 'mask-paint', 'mask-erase', 'warn', 'wall']) {
    assert.match(html, new RegExp('<label class="tool" title="[^"]+"><input type="radio" name="tool" value="' + v + '"'), v);
  }
  for (const id of ['btn-mask-fill', 'btn-mask-clear', 'btn-warn-clear', 'btn-wall-clear']) {
    assert.match(html, new RegExp('id="' + id + '" title="[^"]+"'), id);
  }
  assert.ok(html.includes('「PL同期中」と出ていれば'));
  const howto = read('howto.html');
  assert.ok(howto.includes('予告範囲'), 'マニュアルに予告範囲の説明');
  assert.ok(howto.includes('射程表示'), 'マニュアルに射程表示の説明');
});

test('最終ポリッシュ: 背景注記と2タブ警告の自動解除がある', () => {
  const howto = read('howto.html');
  assert.ok(howto.includes('埋め込み背景画像はPL側に表示されません（URL指定の背景は表示されます）'));
  assert.ok(appJs.includes('clearOtherTabWarning'), 'heartbeat途絶で警告を消す');
  assert.ok(appJs.includes('otherTabWarned'), 'ステータス警告は一度だけ');
  assert.ok(appJs.includes('Date.now() - otherTabLastSeen >= 12000'));
});
