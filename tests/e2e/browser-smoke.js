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
    await cdp.eval(`document.getElementById('btn-next').click(); true`);
    check('順送りで次の行動者へ', (await cdp.eval(`document.getElementById('current-name').textContent`)) === '深きもの');
    check('行動済みはグレーアウト', (await cdp.eval(`document.querySelector('#order-list .order-item').classList.contains('acted') && getComputedStyle(document.querySelector('.order-item.acted')).opacity`)) === '0.45');
    await cdp.eval(`document.getElementById('btn-next').click(); document.getElementById('btn-next').click(); true`);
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

    // --- 予告範囲 ---
    await cdp.eval(`document.querySelector('input[name=tool][value=warn]').click(); true`);
    const w = await cellCenter(8, 2);
    await cdp.click(w.x, w.y);
    check('予告範囲を設置して赤点滅', (await cdp.eval(`(() => { const c = document.querySelector('#warn-layer .cell.warn'); return c ? getComputedStyle(c).animationName + '@' + c.style.left + ',' + c.style.top : null; })()`)) === 'blink-warn@448px,112px');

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
