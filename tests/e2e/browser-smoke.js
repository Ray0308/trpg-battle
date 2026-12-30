'use strict';

/*
 * ヘッドレス Chrome / Edge で index.html を開き、主要操作を実際に行って確認するスモークテスト。
 * 使い方 (リポジトリのルートで): node tests/e2e/browser-smoke.js [ブラウザ実行ファイルのパス] [--keep]
 * 一時プロファイルとスクリーンショットは tests/e2e/.out/ に作り、--keep 指定が無ければ終了時に削除する。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const OUT = path.join(__dirname, '.out');
const PROFILE = path.join(OUT, 'profile');
const KEEP = process.argv.includes('--keep');

const CANDIDATES = [
  process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (detail !== undefined ? ' — ' + JSON.stringify(detail) : ''));
}

async function waitFor(fn, timeout = 10000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout');
    await sleep(100);
  }
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval error: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    return r.result.value;
  }
  async mouse(type, x, y) {
    await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  }
  async drag(from, to, steps = 6) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, buttons: 0 });
    await this.mouse('mousePressed', from.x, from.y);
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await this.mouse('mouseMoved', x, y);
    }
    await this.mouse('mouseReleased', to.x, to.y);
    await sleep(150);
  }
  async click(x, y) {
    await this.drag({ x, y }, { x, y }, 1);
  }
  async screenshot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, name + '.png');
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }
}

async function main() {
  const exe = CANDIDATES.find((p) => fs.existsSync(p));
  if (!exe) throw new Error('Chrome / Edge が見つかりません');
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(PROFILE, { recursive: true });

  const browser = spawn(exe, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE,
    '--window-size=1400,1000', 'about:blank'
  ], { stdio: 'ignore' });

  let cdp;
  try {
    const portFile = path.join(PROFILE, 'DevToolsActivePort');
    const port = await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(), 15000);
    const targets = await waitFor(async () => {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      return list.find((t) => t.type === 'page');
    });
    const ws = new WebSocket(targets.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    cdp = new Cdp(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });

    const url = pathToFileURL(path.join(ROOT, 'index.html')).href;
    await cdp.send('Page.navigate', { url });
    await waitFor(() => cdp.eval('document.body && document.body.dataset.ready === "true"'));
    await cdp.eval('localStorage.clear(); location.reload(); true');
    await sleep(300);
    await waitFor(() => cdp.eval('document.body && document.body.dataset.ready === "true"'));
    // confirm ダイアログは自動で OK
    await cdp.eval('window.confirm = () => true; true');

    // --- 駒の追加 ---
    const addPiece = (name, faction, dex, hp) => cdp.eval(`(() => {
      document.getElementById('add-name').value = ${JSON.stringify(name)};
      document.getElementById('add-faction').value = ${JSON.stringify(faction)};
      document.getElementById('add-dex').value = '${dex}';
      document.getElementById('add-hp').value = '${hp}';
      document.getElementById('add-form').requestSubmit();
      return true;
    })()`);
    await addPiece('探索者A', 'PC', 60, 12);
    await addPiece('Harvey Walters', 'PC', 80, 10);
    await addPiece('深きもの', '敵', 70, 15);
    const orderNames = await cdp.eval(`[...document.querySelectorAll('#order-list .ord-name')].map(e => e.textContent)`);
    check('駒追加後の行動順がDEX降順', JSON.stringify(orderNames) === JSON.stringify(['Harvey Walters', '深きもの', '探索者A']), orderNames);
    check('盤面に駒が3つ表示される', (await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`)) === 3);
    check('画像未指定の駒はイニシャル表示', (await cdp.eval(`[...document.querySelectorAll('.piece .initials')].map(e => e.textContent).join(',')`)) === '探索,HW,深き');
    check('上部バーに行動中/次が表示される',
      (await cdp.eval(`document.getElementById('current-name').textContent + '|' + document.getElementById('next-name').textContent`)) === 'Harvey Walters|深きもの');
    check('行動中の行が赤点滅アニメーション', (await cdp.eval(`getComputedStyle(document.querySelector('.order-item.current')).animationName`)) === 'blink-row');

    // --- ドラッグ移動 (マス吸着) ---
    const cellCenter = (x, y) => cdp.eval(`(() => {
      const r = document.getElementById('board').getBoundingClientRect();
      return { x: r.left + (${x} + 0.5) * 56, y: r.top + (${y} + 0.5) * 56 };
    })()`);
    const first = await cdp.eval(`(() => { const p = document.querySelector('.piece'); return { name: p.querySelector('.piece-name').textContent, left: p.style.left, top: p.style.top }; })()`);
    const from = await cellCenter(0, 0);
    const to = await cellCenter(4, 3);
    await cdp.drag(from, { x: to.x + 12, y: to.y - 9 });
    const moved = await cdp.eval(`(() => { const p = [...document.querySelectorAll('.piece')].find(e => e.querySelector('.piece-name').textContent === ${JSON.stringify(first.name)}); return { left: p.style.left, top: p.style.top }; })()`);
    check('ドラッグでマスに吸着して移動', moved.left === 4 * 56 + 'px' && moved.top === 3 * 56 + 'px', moved);
    check('移動がログに残る', (await cdp.eval(`document.querySelector('#log-list li').textContent`)).includes('移動: ' + first.name + ' A1 → E4'));

    // --- 順送り・ラウンド ---
    await cdp.eval(`document.getElementById('btn-phase-advance').click(); true`);
    check('順送りで次の行動者へ', (await cdp.eval(`document.getElementById('current-name').textContent`)) === '深きもの');
    check('行動済みはグレーアウト', (await cdp.eval(`document.querySelector('#order-list .order-item').classList.contains('acted') && getComputedStyle(document.querySelector('.order-item.acted')).opacity`)) === '0.45');
    await cdp.eval(`document.getElementById('btn-phase-advance').click(); document.getElementById('btn-phase-advance').click(); true`);
    check('末尾から順送りでラウンド2', (await cdp.eval(`document.getElementById('round-num').textContent`)) === '2');
    check('ラウンド開始がログに残る', (await cdp.eval(`[...document.querySelectorAll('#log-list li')].some(li => li.textContent.includes('ラウンド2開始'))`)));
    await cdp.eval(`document.querySelectorAll('#order-list .order-item')[0].querySelector('[data-act=down]').click(); true`);
    const swapped = await cdp.eval(`[...document.querySelectorAll('#order-list .ord-name')].map(e => e.textContent)`);
    check('行動順の上下入れ替え', swapped[0] === '深きもの' && swapped[1] === 'Harvey Walters', swapped);

    // --- ダイス ---
    await cdp.eval(`document.getElementById('btn-d100').click(); true`);
    const d100 = await cdp.eval(`parseInt(document.querySelector('#dice-result .total').textContent, 10)`);
    check('1D100 の結果が1〜100', d100 >= 1 && d100 <= 100, d100);
    await cdp.eval(`(() => { const i = document.getElementById('dice-expr'); i.value = '2D6+2'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
    const d26 = await cdp.eval(`parseInt(document.querySelector('#dice-result .total').textContent, 10)`);
    check('任意ダイス式 2D6+2 の結果が4〜14', d26 >= 4 && d26 <= 14, d26);
    check('ダイスがログに残る', (await cdp.eval(`document.querySelector('#log-list li').textContent`)).includes('2D6+2 →'));
    await cdp.eval(`(() => { const i = document.getElementById('dice-expr'); i.value = '1D6*'; document.getElementById('btn-roll').click(); return true; })()`);
    check('不正なダイス式はエラー表示', await cdp.eval(`document.getElementById('dice-result').classList.contains('error')`));

    // --- 駒の編集・状態エフェクト ---
    await cdp.eval(`document.querySelectorAll('#order-list .order-item')[0].click(); true`);
    check('行動順クリックで編集欄に表示', (await cdp.eval(`document.getElementById('ed-name').value`)) === '深きもの');
    await cdp.eval(`document.querySelector('.stat-row[data-stat=hp] [data-delta="-1"]').click(); true`);
    check('HP −ボタンで減少', (await cdp.eval(`document.getElementById('ed-hp-cur').value`)) === '14');
    check('数値変更がログに残る', (await cdp.eval(`document.querySelector('#log-list li').textContent`)).includes('数値変更: 深きもの HP 15 → 14'));
    await cdp.eval(`(() => { const i = document.getElementById('ed-san-max'); i.value = '77'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    check('SAN最大の直接入力', (await cdp.eval(`document.querySelector('#log-list li').textContent`)).includes('SAN最大 50 → 77'));
    await cdp.eval(`(() => { const c = document.getElementById('ed-casting'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    check('詠唱で回転する魔法陣を表示', (await cdp.eval(`(() => { const m = document.querySelector('.piece.casting .magic-circle'); return !!m && getComputedStyle(m).animationName; })()`)) === 'spin');
    await cdp.eval(`(() => { const c = document.getElementById('ed-hidden'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    check('隠蔽で半透明', (await cdp.eval(`getComputedStyle(document.querySelector('.piece.state-hidden')).opacity`)) === '0.4');
    await cdp.eval(`(() => { const i = document.getElementById('ed-image'); i.value = 'javascript:alert(1)'; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    check('危険な画像URLは拒否', (await cdp.eval(`document.querySelectorAll('.piece img').length`)) === 0);
    const pngData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await cdp.eval(`(() => { const i = document.getElementById('ed-image'); i.value = ${JSON.stringify(pngData)}; i.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    check('画像URLで駒素材を差し替え', (await cdp.eval(`document.querySelectorAll('.piece img').length`)) === 1);

    // --- 射程範囲 ---
    await cdp.eval(`(() => { const r = document.getElementById('range-radius'); r.value = '2'; const s = document.getElementById('range-show'); s.checked = true; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const rangeCount = await cdp.eval(`document.querySelectorAll('#range-layer .cell.range').length`);
    check('選択駒中心に射程範囲を表示', rangeCount > 0 && rangeCount <= 25, rangeCount);
    const rangeStyle = await cdp.eval(`(() => { const s = getComputedStyle(document.querySelector('#range-layer .cell.range')); return { anim: s.animationName, dur: s.animationDuration, iter: s.animationIterationCount, bg: s.backgroundColor, outline: s.outlineStyle + ' ' + s.outlineColor }; })()`);
    check('射程は赤点滅（blink-range・無限・赤系の塗り）で青ではない',
      rangeStyle.anim === 'blink-range' && rangeStyle.iter === 'infinite' && rangeStyle.bg === 'rgba(217, 68, 59, 0.24)'
      && !/74, 143, 224|120, 180, 255/.test(rangeStyle.bg + rangeStyle.outline), rangeStyle);
    const rangeMidOpacity = await cdp.eval(`(() => { const c = document.querySelector('#range-layer .cell.range'); const a = c.getAnimations()[0]; a.pause(); a.currentTime = 800; const o = getComputedStyle(c).opacity; a.play(); return o; })()`);
    check('射程の点滅で不透明度が実際に変化する（周期の中間で0.35）', rangeMidOpacity === '0.35', rangeMidOpacity);

    // --- 予告範囲 ---
    await cdp.eval(`document.querySelector('input[name=tool][value=warn]').click(); true`);
    const w = await cellCenter(8, 2);
    await cdp.click(w.x, w.y);
    check('予告範囲を設置して赤点滅', (await cdp.eval(`(() => { const c = document.querySelector('#warn-layer .cell.warn'); return c ? getComputedStyle(c).animationName + '@' + c.style.left + ',' + c.style.top : null; })()`)) === 'blink-warn@448px,112px');
    const warnVsRange = await cdp.eval(`(() => { const w = getComputedStyle(document.querySelector('#warn-layer .cell.warn')); const r = getComputedStyle(document.querySelector('#range-layer .cell.range')); return { warn: w.backgroundColor + '/' + w.animationDuration + '/' + w.outlineStyle, range: r.backgroundColor + '/' + r.animationDuration + '/' + r.outlineStyle }; })()`);
    check('射程と予告範囲は濃さ・枠線・点滅周期で区別できる', warnVsRange.warn === 'rgba(217, 68, 59, 0.45)/1s/none' && warnVsRange.range === 'rgba(217, 68, 59, 0.24)/1.6s/dashed', warnVsRange);

    // --- マスク ---
    await cdp.eval(`document.querySelector('input[name=tool][value=mask-paint]').click(); true`);
    await cdp.drag(await cellCenter(3, 3), await cellCenter(6, 3), 12);
    const maskCount = await cdp.eval(`document.querySelectorAll('#mask-layer .cell.mask').length`);
    check('ドラッグでマスクを連続塗り', maskCount === 4, maskCount);
    check('KP表示ではマスクが半透明', (await cdp.eval(`getComputedStyle(document.querySelector('.cell.mask')).backgroundColor`)) === 'rgba(0, 0, 0, 0.55)');
    await cdp.screenshot('kp-view');
    const piecesBefore = await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`);
    await cdp.eval(`document.getElementById('btn-view-toggle').click(); true`);
    check('PL表示ではマスクが不透明', (await cdp.eval(`getComputedStyle(document.querySelector('.cell.mask')).backgroundColor`)) === 'rgb(0, 0, 0)');
    check('PL表示ではマスク下の駒を描画しない', (await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`)) === piecesBefore - 1);
    check('PL表示ではKP専用UIを隠す', (await cdp.eval(`getComputedStyle(document.getElementById('toolbar')).display`)) === 'none');
    await cdp.screenshot('pl-view');
    await cdp.eval(`document.getElementById('btn-view-toggle').click(); true`);
    await cdp.eval(`document.querySelector('input[name=tool][value=mask-erase]').click(); true`);
    const e1 = await cellCenter(3, 3);
    await cdp.click(e1.x, e1.y);
    check('マスクを消す', (await cdp.eval(`document.querySelectorAll('#mask-layer .cell.mask').length`)) === 3);

    // --- Undo ---
    await cdp.eval(`document.getElementById('btn-undo').click(); true`);
    check('Undoで直前のマスク消去を取り消し', (await cdp.eval(`document.querySelectorAll('#mask-layer .cell.mask').length`)) === 4);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 });
    await sleep(100);
    check('Ctrl+Z でもUndo', (await cdp.eval(`document.querySelectorAll('#mask-layer .cell.mask').length`)) === 0);

    // --- 盤面設定 ---
    await cdp.eval(`(() => { document.getElementById('cfg-cols').value = '16'; document.getElementById('cfg-rows').value = '8'; document.getElementById('board-form').requestSubmit(); return true; })()`);
    check('マス数変更', (await cdp.eval(`getComputedStyle(document.getElementById('board')).width`)) === 16 * 56 + 'px');
    await cdp.eval(`(() => { document.getElementById('cfg-bg-url').value = ${JSON.stringify(pngData)}; document.getElementById('btn-bg-apply').click(); return true; })()`);
    check('背景画像を指定', await cdp.eval(`!document.getElementById('board-bg').hidden && document.getElementById('board-bg').src.startsWith('data:image/png')`));

    // --- 自動保存と再開 ---
    await sleep(500);
    const logCount = await cdp.eval(`document.querySelectorAll('#log-list li').length`);
    await cdp.eval(`location.reload(); true`);
    await sleep(300);
    await waitFor(() => cdp.eval('document.body && document.body.dataset.ready === "true"'));
    check('再読込でlocalStorageから再開（駒数）', (await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`)) === 3);
    check('再読込でlocalStorageから再開（ラウンド・ログ）',
      (await cdp.eval(`document.getElementById('round-num').textContent + '/' + document.querySelectorAll('#log-list li').length`)) === '2/' + logCount);

    // --- JSON 読み込み ---
    const importFile = path.join(OUT, 'import.json');
    fs.writeFileSync(importFile, JSON.stringify({
      format: 'trpg-battle', version: 1,
      state: { board: { cols: 8, rows: 8 }, pieces: [{ id: 'x1', name: '読込テスト', dex: 40, x: 2, y: 2 }], round: 5 }
    }));
    const doc = await cdp.send('DOM.getDocument');
    const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-json' });
    await cdp.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [importFile] });
    await waitFor(() => cdp.eval(`document.getElementById('round-num').textContent === '5'`), 5000);
    check('JSON読み込み', (await cdp.eval(`[...document.querySelectorAll('#order-list .ord-name')].map(e => e.textContent).join()`)) === '読込テスト');
    await cdp.eval(`window.confirm = () => true; document.getElementById('btn-undo').click(); true`);
    check('JSON読み込みをUndoで戻せる', (await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`)) === 3);

    // --- いあキャラ (ココフォリア出力) 取り込み ---
    const importCcfolia = (text, faction) => cdp.eval(`(() => {
      document.getElementById('add-faction').value = ${JSON.stringify(faction)};
      document.getElementById('ccfolia-json').value = ${JSON.stringify(text)};
      document.getElementById('btn-ccfolia-import').click();
      return true;
    })()`);
    await importCcfolia('{"kind":"character","data":{"name":"壊れ"', 'PC');
    check('いあキャラ取り込み: 不正JSONはエラー表示で盤面を変えない',
      (await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length === 3 && document.getElementById('status-msg').classList.contains('error') && document.getElementById('status-msg').textContent.includes('JSON')`)));
    const iaChara = {
      kind: 'character',
      data: {
        name: '浦井 京介 (うらい きょうすけ)', initiative: 40, externalUrl: 'https://iachara.com/view/14394807', iconUrl: pngData,
        commands: 'CC<={SAN} 【正気度ロール】\nCC<=65 【目星】\n',
        status: [{ label: 'HP', value: 11, max: 11 }, { label: 'MP', value: 10, max: 10 }, { label: 'SAN', value: 57, max: 57 }, { label: '幸運', value: 60, max: 60 }],
        params: [{ label: 'STR', value: '50' }, { label: 'DEX', value: '40' }, { label: 'MOV', value: '7' }]
      }
    };
    await importCcfolia(JSON.stringify(iaChara), 'PC');
    check('いあキャラ取り込み: 駒が追加される', (await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`)) === 4);
    check('いあキャラ取り込み: ログに名前・陣営・DEX',
      (await cdp.eval(`document.querySelector('#log-list li').textContent`)).includes('いあキャラ取り込み: 浦井 京介 (うらい きょうすけ)（PC / DEX 40）'));
    const imported = await cdp.eval(`({
      text: document.getElementById('ccfolia-json').value,
      name: document.getElementById('ed-name').value,
      hp: document.getElementById('ed-hp-cur').value + '/' + document.getElementById('ed-hp-max').value,
      san: document.getElementById('ed-san-cur').value + '/' + document.getElementById('ed-san-max').value,
      memo: document.getElementById('ed-memo').value,
      img: !!document.querySelector('.piece.selected img')
    })`);
    check('いあキャラ取り込み: 入力欄クリア・先頭駒を選択・HP/SAN/画像/メモ反映',
      imported.text === '' && imported.name === iaChara.data.name && imported.hp === '11/11' && imported.san === '57/57'
      && imported.img && imported.memo.includes('幸運: 60/60') && imported.memo.includes('CC<=65 【目星】'), imported);
    await cdp.eval(`document.getElementById('btn-undo').click(); true`);
    check('いあキャラ取り込みをUndoで戻せる', (await cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`)) === 3);

    // ---------- 以下は実際のマウスクリック (CDP Input.dispatchMouseEvent) で操作する ----------
    const clickEl = async (selector) => {
      const pt = await cdp.eval(`(() => {
        const e = document.querySelector(${JSON.stringify(selector)});
        if (!e) return null;
        e.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = e.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === e };
      })()`);
      if (!pt) throw new Error('要素が見つかりません: ' + selector);
      if (!pt.hit) throw new Error('要素が他の要素に隠れていてクリックできません: ' + selector);
      await cdp.click(pt.x, pt.y);
    };
    const idByName = (name) => cdp.eval(`(() => { const li = [...document.querySelectorAll('#order-list .order-item')].find(li => li.querySelector('.ord-name').textContent.startsWith(${JSON.stringify(name)})); return li ? li.dataset.id : null; })()`);
    const rowSel = (id, act) => `#order-list .order-item[data-id="${id}"] [data-act=${act}]`;
    const pieceCount = () => cdp.eval(`document.querySelectorAll('#piece-layer .piece').length`);
    const orderNamesNow = () => cdp.eval(`[...document.querySelectorAll('#order-list .ord-name')].map(e => e.textContent)`);
    const currentName = () => cdp.eval(`document.getElementById('current-name').textContent`);

    check('版の不一致警告が出ていない（index.html と app.js の版が一致）',
      !(await cdp.eval(`document.getElementById('status-msg').textContent`)).includes('版が一致しません'));

    // --- 駒追加 → 行動順の行から削除 ---
    await cdp.eval(`(() => { document.getElementById('add-name').value = '削除テスト'; document.getElementById('add-faction').value = '敵'; document.getElementById('add-dex').value = '55'; return true; })()`);
    await clickEl('#add-form button[type=submit]');
    check('クリックで駒を追加', (await pieceCount()) === 4 && (await orderNamesNow()).includes('削除テスト'));
    const delId = await idByName('削除テスト');
    check('行動順の各行に削除・除外ボタンがある',
      await cdp.eval(`[...document.querySelectorAll('#order-list .order-item')].every(li => li.querySelector('[data-act=delete]') && li.querySelector('[data-act=exclude],[data-act=include]'))`));
    await cdp.eval(`window.confirm = () => false; true`);
    await clickEl(rowSel(delId, 'delete'));
    check('削除の確認でキャンセルすると削除しない', (await pieceCount()) === 4);
    await cdp.eval(`window.__confirmMsg = ''; window.confirm = (m) => { window.__confirmMsg = m; return true; }; true`);
    await clickEl(rowSel(delId, 'delete'));
    check('行動順の✕クリック→確認OKで盤面・行動順から削除',
      (await pieceCount()) === 3 && !(await orderNamesNow()).includes('削除テスト') && (await cdp.eval(`window.__confirmMsg`)).includes('「削除テスト」を削除しますか'));
    check('削除がログ・画面メッセージに出る',
      (await cdp.eval(`[...document.querySelectorAll('#log-list li')].some(li => li.textContent.includes('駒を削除: 削除テスト')) && document.getElementById('status-msg').textContent.includes('削除しました')`)));
    await clickEl('#btn-undo');
    check('削除をUndoで復元', (await pieceCount()) === 4 && (await orderNamesNow()).includes('削除テスト'));
    await clickEl(rowSel(delId, 'delete'));
    check('再度削除', (await pieceCount()) === 3);

    // 行動中の駒を削除しても行動順が壊れない
    const beforeDel = await orderNamesNow();
    const curBefore = await currentName();
    const curIdx = beforeDel.findIndex((n) => n.startsWith(curBefore));
    const expectedNext = beforeDel[(curIdx + 1) % beforeDel.length];
    await clickEl(rowSel(await idByName(curBefore), 'delete'));
    const curAfter = await currentName();
    check('行動中の駒を削除すると次の駒が行動中になる',
      expectedNext.startsWith(curAfter) && (await cdp.eval(`document.querySelectorAll('#order-list .order-item.current').length`)) === 1,
      { before: beforeDel, removed: curBefore, now: curAfter });
    await clickEl('#btn-phase-advance');
    check('削除後も順送りできる', (await currentName()) !== curAfter && (await currentName()) !== '―');
    await clickEl('#btn-undo');
    await clickEl('#btn-undo');
    check('Undoで行動中の駒の削除も元に戻る', (await currentName()) === curBefore && (await pieceCount()) === 3);

    // 編集パネルの削除ボタンも維持
    await cdp.eval(`(() => { document.getElementById('add-name').value = '編集から削除'; return true; })()`);
    await clickEl('#add-form button[type=submit]');
    await clickEl('#ed-delete');
    check('編集パネルの「駒を削除」でも削除できる', (await pieceCount()) === 3 && !(await orderNamesNow()).includes('編集から削除'));

    // --- 除外 → 順送りで飛ばす → 復帰 ---
    const names0 = await orderNamesNow();
    const cur0 = await currentName();
    const cur0Idx = names0.findIndex((n) => n.startsWith(cur0));
    const exName = names0[(cur0Idx + 1) % names0.length];
    const exId = await idByName(exName);
    await clickEl(rowSel(exId, 'exclude'));
    check('除外: 行動順に「除外中」表示・番号外・復帰ボタン',
      await cdp.eval(`(() => { const li = document.querySelector('#order-list .order-item[data-id="${exId}"]'); return li.classList.contains('excluded') && li.querySelector('.ord-no').textContent === '除' && !!li.querySelector('[data-act=include]') && li.textContent.includes('除外中'); })()`));
    check('除外: 盤面の駒に除外表示（グレー＋「除外」）',
      await cdp.eval(`(() => { const p = document.querySelector('#piece-layer .piece[data-id="${exId}"]'); return !!p && p.classList.contains('excluded') && p.querySelector('.excluded-badge').textContent === '除外'; })()`));
    check('除外: 上部バーの「次」が除外駒を飛ばす', !exName.startsWith(await cdp.eval(`document.getElementById('next-name').textContent`)));
    const seen = [];
    for (let i = 0; i < names0.length * 2; i++) {
      await clickEl('#btn-phase-advance');
      seen.push(await currentName());
    }
    check('除外: 順送り（2周）で除外駒が一度も行動中にならない', seen.every((n) => !exName.startsWith(n)) && seen.length === names0.length * 2, seen);
    check('除外: 除外中の件数案内', (await cdp.eval(`document.getElementById('order-excluded-note').textContent`)).includes('除外中 1件'));
    await cdp.eval(`window.scrollTo(0, 0); true`);
    await cdp.screenshot('excluded');
    await clickEl('#btn-view-toggle');
    check('除外: PL表示では盤面・行動順に出さない',
      await cdp.eval(`!document.querySelector('#piece-layer .piece[data-id="${exId}"]') && !document.querySelector('#order-list .order-item[data-id="${exId}"]')`));
    check('PL表示では行の削除・除外ボタンを隠す',
      await cdp.eval(`[...document.querySelectorAll('#order-list .ord-act')].every(e => getComputedStyle(e).display === 'none')`));
    await clickEl('#btn-view-toggle');
    await sleep(500);
    await cdp.eval(`location.reload(); true`);
    await sleep(300);
    await waitFor(() => cdp.eval('document.body && document.body.dataset.ready === "true"'));
    await cdp.eval(`window.confirm = () => true; true`);
    check('除外状態は自動保存から再開しても残る',
      await cdp.eval(`document.querySelector('#order-list .order-item[data-id="${exId}"]').classList.contains('excluded')`));
    await clickEl(rowSel(exId, 'include'));
    check('復帰: ワンクリックで行動順に戻る（除外表示が消える）',
      await cdp.eval(`(() => { const li = document.querySelector('#order-list .order-item[data-id="${exId}"]'); return !li.classList.contains('excluded') && !!li.querySelector('[data-act=exclude]') && !document.querySelector('#piece-layer .piece.excluded'); })()`));
    const seen2 = [];
    for (let i = 0; i < names0.length; i++) {
      await clickEl('#btn-phase-advance');
      seen2.push(await currentName());
    }
    check('復帰: 順送りで再び行動中になる', seen2.some((n) => exName.startsWith(n)), seen2);
    await cdp.eval(`(() => { const li = document.querySelector('#order-list .order-item[data-id="${exId}"]'); li.click(); return true; })()`);
    await clickEl('#ed-exclude');
    check('編集パネルからも除外できる', await cdp.eval(`document.querySelector('#order-list .order-item[data-id="${exId}"]').classList.contains('excluded') && document.getElementById('ed-exclude').textContent === '除外から復帰'`));
    await clickEl('#ed-exclude');
    check('編集パネルから復帰できる', await cdp.eval(`!document.querySelector('#order-list .order-item[data-id="${exId}"]').classList.contains('excluded')`));

    // --- いあキャラ: ユーザー提供サンプルを貼り付け → 取り込みクリック ---
    const userSample = {
      kind: 'character',
      data: {
        name: '浦井 京介', initiative: 40, externalUrl: 'https://iachara.com/view/14394807',
        iconUrl: pngData, // 外部画像の取得を避けるためテストでは埋め込み画像に置き換える
        commands: 'CC<={SAN} 【正気度ロール】\nCC<=65 【目星】\n',
        status: [{ label: 'HP', value: 11, max: 11 }, { label: 'MP', value: 10, max: 10 }, { label: 'SAN', value: 57, max: 57 }, { label: '幸運', value: 60, max: 60 }],
        params: [{ label: 'STR', value: '50' }, { label: 'DEX', value: '40' }, { label: 'MOV', value: '7' }]
      }
    };
    const piecesBeforeImport = await pieceCount();
    await cdp.eval(`document.getElementById('add-faction').value = 'PC'; true`);
    await clickEl('#ccfolia-json');
    await cdp.send('Input.insertText', { text: JSON.stringify(userSample, null, 2) });
    await clickEl('#btn-ccfolia-import');
    const res = await cdp.eval(`(() => {
      const box = document.getElementById('ccfolia-result');
      const btn = document.getElementById('btn-ccfolia-import').getBoundingClientRect();
      const r = box.getBoundingClientRect();
      return { hidden: box.hidden, cls: box.className, text: box.textContent, gap: r.top - btn.bottom, inView: r.top >= 0 && r.bottom <= innerHeight };
    })()`);
    check('取り込み: ボタン直下の結果欄に成功件数・名前・盤面位置・行動順をその場表示',
      !res.hidden && res.cls.includes('ok') && res.text.includes('1件の駒を取り込みました') && res.text.includes('浦井 京介')
      && res.text.includes('盤面 ') && res.text.includes('行動順 ') && res.text.includes('HP 11/11 MP 10/10 SAN 57/57')
      && res.gap >= 0 && res.gap < 40 && res.inView, res);
    const impId = await idByName('浦井 京介');
    check('取り込み: 駒が盤面と行動順に表示され、強調表示される',
      (await pieceCount()) === piecesBeforeImport + 1 && !!impId
      && (await cdp.eval(`!!document.querySelector('#piece-layer .piece.recent[data-id="${impId}"]') && !!document.querySelector('#order-list .order-item.recent[data-id="${impId}"]')`)));
    check('取り込み: DEX40の位置に入り、編集欄に HP/MP/SAN が入る',
      (await cdp.eval(`document.getElementById('ed-name').value + '|' + document.getElementById('ed-dex').value + '|' + document.getElementById('ed-hp-cur').value + '|' + document.getElementById('ed-mp-cur').value + '|' + document.getElementById('ed-san-cur').value`)) === '浦井 京介|40|11|10|57');
    await cdp.screenshot('import-ok');

    // --- 空欄・不正 JSON で取り込み → その場エラー ---
    await clickEl('#btn-ccfolia-import');
    const empty = await cdp.eval(`(() => { const box = document.getElementById('ccfolia-result'); return { hidden: box.hidden, cls: box.className, text: box.textContent }; })()`);
    check('空欄で取り込み: ボタン直下に貼り付けを促すエラー', !empty.hidden && empty.cls.includes('error') && empty.text.includes('貼り付け'), empty);
    check('空欄で取り込み: 駒は増えない', (await pieceCount()) === piecesBeforeImport + 1);
    await clickEl('#ccfolia-json');
    await cdp.send('Input.insertText', { text: '{"kind":"character","data":{"name":"壊れ"' });
    check('入力し直すと前回の結果表示は消える', await cdp.eval(`document.getElementById('ccfolia-result').hidden`));
    await clickEl('#btn-ccfolia-import');
    const bad = await cdp.eval(`(() => { const box = document.getElementById('ccfolia-result'); return { hidden: box.hidden, cls: box.className, text: box.textContent }; })()`);
    check('不正JSONで取り込み: ボタン直下に失敗理由', !bad.hidden && bad.cls.includes('error') && bad.text.includes('JSONとして読み取れません') && bad.text.includes('駒は追加していません'), bad);
    await cdp.screenshot('import-error');
    await clickEl('#btn-undo');
    check('取り込みをUndoで戻せる（クリック操作）・結果表示も消える',
      (await pieceCount()) === piecesBeforeImport && (await cdp.eval(`document.getElementById('ccfolia-result').hidden`)));

    // --- キャッシュ対策: 旧 index.html (版 meta・新要素なし) と新 app.js の組み合わせでも止まらず再読込を促す ---
    const oldHtml = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      new MutationObserver((list, obs) => {
        document.querySelectorAll('meta[name="app-version"], #ccfolia-result, #ed-exclude, #order-excluded-note').forEach((e) => e.remove());
      }).observe(document, { childList: true, subtree: true });` });
    await cdp.eval(`location.reload(); true`);
    await sleep(300);
    await waitFor(() => cdp.eval('document.body && document.body.dataset.ready === "true"'));
    await sleep(3500);
    const stale = await cdp.eval(`({ msg: document.getElementById('status-msg').textContent, pieces: document.querySelectorAll('#piece-layer .piece').length, hasMeta: !!document.querySelector('meta[name="app-version"]') })`);
    check('旧HTML＋新JSでも画面が動き、版の不一致と再読込を常時表示', !stale.hasMeta && stale.pieces === piecesBeforeImport
      && stale.msg.includes('版が一致しません') && stale.msg.includes('Ctrl+Shift+R'), stale);
    await cdp.eval(`window.confirm = () => true; true`);
    await clickEl('#btn-ccfolia-import');
    check('旧HTML＋新JSでも取り込みボタンは反応する（画面上部にエラー表示）',
      (await cdp.eval(`document.getElementById('status-msg').textContent`)).includes('貼り付けてください'));
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: oldHtml.identifier });
    await cdp.eval(`location.reload(); true`);
    await sleep(300);
    await waitFor(() => cdp.eval('document.body && document.body.dataset.ready === "true"'));

    // --- 回帰: 第1ラウンド・全員未行動で KP が手動指定した行動中が、他の駒の操作で勝手に変わらない ---
    await cdp.eval(`window.confirm = () => true; document.getElementById('btn-reset-all').click(); true`);
    await cdp.eval(`document.querySelector('input[name=tool][value=move]').click(); true`);
    for (const [n, dex] of [['甲', 80], ['乙', 60], ['丙', 40], ['丁', 20]]) await addPiece(n, 'PC', dex, 10);
    const currentRows = () => cdp.eval(`[...document.querySelectorAll('#order-list .order-item.current .ord-name')].map(e => e.textContent)`);
    const curIs = async (name) => (await currentName()) === name && JSON.stringify(await currentRows()) === JSON.stringify([name])
      && (await cdp.eval(`(() => { const a = document.querySelectorAll('#piece-layer .piece.active'); return a.length === 1 && a[0].querySelector('.piece-name').textContent; })()`)) === name;
    check('回帰: 新しい戦闘・ラウンド1・全員未行動で先頭が行動中',
      (await cdp.eval(`document.getElementById('round-num').textContent`)) === '1' && (await curIs('甲'))
      && (await cdp.eval(`document.querySelectorAll('#order-list .order-item.acted').length`)) === 0);
    await clickEl(`#order-list .order-item[data-id="${await idByName('乙')}"] .ord-name`);
    await clickEl('#ed-set-active');
    check('回帰: 乙を手動で行動中に指定', await curIs('乙'));
    await clickEl(rowSel(await idByName('丙'), 'delete'));
    check('回帰: 無関係な丙を削除しても行動中は乙のまま（上部バー・行動順・盤面）', (await curIs('乙')) && !(await orderNamesNow()).includes('丙'));
    await clickEl('#btn-undo');
    check('回帰: 削除のUndo後も行動中は乙', (await curIs('乙')) && (await orderNamesNow()).includes('丙'));
    const heiId = await idByName('丙');
    await clickEl(rowSel(heiId, 'exclude'));
    check('回帰: 無関係な丙を除外しても行動中は乙のまま', await curIs('乙'));
    await clickEl(rowSel(heiId, 'include'));
    check('回帰: 丙を復帰しても行動中は乙のまま', await curIs('乙'));
    await clickEl(rowSel(await idByName('甲'), 'exclude'));
    await clickEl(rowSel(await idByName('甲'), 'include'));
    check('回帰: 行動中より前の甲を除外・復帰しても行動中は乙のまま', await curIs('乙'));
    const logsBeforeSort = await cdp.eval(`document.querySelectorAll('#log-list li').length`);
    await clickEl('#btn-sort-dex');
    check('回帰: 並びが変わらないDEX再整列は行動中・ログとも変えない',
      (await curIs('乙')) && (await cdp.eval(`document.querySelectorAll('#log-list li').length`)) === logsBeforeSort);
    await clickEl('#btn-undo');
    check('回帰: 直前のUndoは再整列ではなく甲の復帰を取り消す（画面とUndoの整合）',
      (await curIs('乙')) && (await cdp.eval(`document.querySelector('#order-list .order-item[data-id="${await idByName('甲')}"]').classList.contains('excluded')`)));
    await clickEl(rowSel(await idByName('甲'), 'include'));
    await clickEl(rowSel(await idByName('丁'), 'up'));
    await clickEl(rowSel(await idByName('丁'), 'up'));
    await clickEl(rowSel(await idByName('丁'), 'up'));
    check('回帰: 上下入れ替えで丁を先頭にしても行動中は乙のまま', (await curIs('乙')) && (await orderNamesNow())[0] === '丁');
    await clickEl('#btn-sort-dex');
    check('回帰: DEX順に再整列しても行動中は乙のまま',
      (await curIs('乙')) && JSON.stringify(await orderNamesNow()) === JSON.stringify(['甲', '乙', '丙', '丁']));
    await addPiece('戊', 'PC', 99, 10);
    check('回帰: 先頭に入る駒を追加しても行動中は乙のまま', (await curIs('乙')) && (await orderNamesNow())[0] === '戊');
    await cdp.eval(`location.reload(); true`);
    await sleep(300);
    await waitFor(() => cdp.eval('document.body && document.body.dataset.ready === "true"'));
    await cdp.eval(`window.confirm = () => true; true`);
    await clickEl(rowSel(await idByName('丙'), 'delete'));
    check('回帰: 再読込（自動保存から再開）後も手動指定が残り、削除で変わらない', await curIs('乙'));
    await clickEl(rowSel(await idByName('乙'), 'delete'));
    check('回帰: 行動中の乙自身を削除すると次の丁へ送り、ラウンドは進まない',
      (await curIs('丁')) && (await cdp.eval(`document.getElementById('round-num').textContent`)) === '1');
    await clickEl('#btn-undo');
    await clickEl(rowSel(await idByName('乙'), 'exclude'));
    check('回帰: 行動中の乙自身を除外すると次の丁へ送る', (await curIs('丁')) && (await cdp.eval(`document.getElementById('round-num').textContent`)) === '1');

    // --- 除外駒を選択して射程表示 → PL表示で射程を出さない ---
    const otsuId = await idByName('乙');
    await clickEl(`#order-list .order-item[data-id="${otsuId}"] .ord-name`);
    await cdp.eval(`(() => { const s = document.getElementById('range-show'); s.checked = true; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    const kpRange = await cdp.eval(`document.querySelectorAll('#range-layer .cell.range').length`);
    check('KP表示では除外中の駒を選択して射程を表示できる', kpRange > 0, kpRange);
    await clickEl('#btn-view-toggle');
    check('PL表示では除外中の駒も射程も描画しない',
      (await cdp.eval(`document.querySelectorAll('#range-layer .cell.range').length`)) === 0
      && !(await cdp.eval(`!!document.querySelector('#piece-layer .piece[data-id="${otsuId}"]')`)));
    await clickEl('#btn-view-toggle');
    check('KP表示に戻すと射程が再表示される', (await cdp.eval(`document.querySelectorAll('#range-layer .cell.range').length`)) === kpRange);
    await cdp.screenshot('pinned-range');
    await clickEl(rowSel(otsuId, 'include'));
    const otsuPos = await cdp.eval(`(() => { const p = document.querySelector('#piece-layer .piece[data-id="${otsuId}"]'); return { x: parseInt(p.style.left, 10) / 56, y: parseInt(p.style.top, 10) / 56 }; })()`);
    await cdp.eval(`document.querySelector('input[name=tool][value=mask-paint]').click(); true`);
    const otsuCell = await cellCenter(otsuPos.x, otsuPos.y);
    await cdp.click(otsuCell.x, otsuCell.y);
    await clickEl('#btn-view-toggle');
    check('PL表示ではマスク下の駒の射程も描画しない',
      (await cdp.eval(`document.querySelectorAll('#range-layer .cell.range').length`)) === 0
      && !(await cdp.eval(`!!document.querySelector('#piece-layer .piece[data-id="${otsuId}"]')`)));
    await clickEl('#btn-view-toggle');
    check('KP表示ではマスク下の駒の射程を表示する', (await cdp.eval(`document.querySelectorAll('#range-layer .cell.range').length`)) === kpRange);
    await cdp.eval(`document.querySelector('input[name=tool][value=move]').click(); true`);

    // --- スマホ幅 ---
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await sleep(300);
    const overflow = await cdp.eval(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    check('スマホ幅でページが横にはみ出さない（盤面は枠内スクロール）', overflow <= 0, overflow);
    await cdp.screenshot('mobile');

    const errors = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown'
      || (e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error'));
    check('JS例外・console.error が無い', errors.length === 0, errors.map((e) => JSON.stringify(e.params).slice(0, 300)));
  } finally {
    try { if (cdp) await cdp.send('Browser.close'); } catch (e) { /* 既に終了 */ }
    await sleep(500);
    if (browser.exitCode === null) browser.kill();
    await sleep(500);
    if (!KEEP) {
      for (let i = 0; i < 5; i++) {
        try { fs.rmSync(OUT, { recursive: true, force: true }); break; } catch (e) { await sleep(500); }
      }
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
