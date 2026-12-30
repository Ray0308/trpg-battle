/**
 * クトゥルフTRPG 戦闘ページ PL同期用 GAS (battle-sync.gs)
 *
 * KPの操作をPLの端末へ自動反映するための「中継箱」です。
 * KPが送ったPL表示用データ (秘匿駒を含まない) を部屋コードごとに
 * スプレッドシートへ保存し、PLが数秒ごとに取得します。
 *
 * 設置手順 (KPが1回だけ):
 *   1. Googleドライブで新しいスプレッドシートを作る (名前は自由。例: trpg-battle-sync)
 *   2. メニュー「拡張機能 → Apps Script」を開く
 *   3. 最初から入っているコードを全部消して、このファイルの中身を貼り付けて保存
 *   4. 右上「デプロイ → 新しいデプロイ」→ 種類「ウェブアプリ」
 *        - 次のユーザーとして実行: 自分
 *        - アクセスできるユーザー: 全員
 *   5. 発行されたウェブアプリURL (https://script.google.com/macros/s/.../exec) を
 *      戦闘ページの「PL同期」パネルに貼る
 *
 * 注意:
 *   - 部屋コードを知っている人は、その部屋のPL表示用データを読み書きできます。
 *     部屋コードは推測されにくいものを使い、PL以外に配らないでください。
 *   - 秘匿駒の情報はKP側で除外してから送るため、ここには届きません。
 *   - コードを直したら「デプロイを管理 → 編集 → 新バージョン」で再デプロイしてください。
 */

var SHEET_NAME = 'pl_sync';
var CHUNK_SIZE = 45000; // セル上限 50,000 文字に余裕を持たせた分割単位
var MAX_CHUNKS = 20;
var HEADERS = ['room', 'updated_at', 'revision', 'chunk_count'];

function buildHeaders_() {
  var headers = HEADERS.slice();
  for (var i = 1; i <= MAX_CHUNKS; i++) headers.push('data_' + i);
  return headers;
}

function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('no_spreadsheet: スプレッドシートに紐づけて設置してください');
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME, ss.getNumSheets());
    sheet.appendRow(buildHeaders_());
  } else if (sheet.getLastRow() === 0) {
    sheet.appendRow(buildHeaders_());
  }
  return sheet;
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function validateRoom_(room) {
  if (typeof room !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(room)) {
    throw new Error('invalid_room');
  }
  return room;
}

function splitChunks_(text) {
  var chunks = [];
  for (var i = 0; i < text.length; i += CHUNK_SIZE) chunks.push(text.slice(i, i + CHUNK_SIZE));
  if (chunks.length > MAX_CHUNKS) throw new Error('data_too_large');
  return chunks;
}

/** 先頭の ' でスプレッドシートの自動変換 (数式・数値・日付) を防ぐ。 */
function asText_(value) {
  return value === '' ? '' : "'" + value;
}

function findRow_(sheet, room) {
  var values = sheet.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][0]) === room) return { rowNumber: r + 1, values: values[r] };
  }
  return null;
}

function handleSave_(req) {
  var room = validateRoom_(req.room);
  if (!req.data || typeof req.data !== 'object') throw new Error('invalid_data');
  var json = JSON.stringify(req.data);
  var chunks = splitChunks_(json);

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_();
    var found = findRow_(sheet, room);
    var revision = (found ? Number(found.values[2]) || 0 : 0) + 1;
    var updatedAt = new Date().toISOString();
    var row = [asText_(room), asText_(updatedAt), revision, chunks.length];
    for (var i = 0; i < MAX_CHUNKS; i++) row.push(asText_(chunks[i] || ''));
    if (found) sheet.getRange(found.rowNumber, 1, 1, row.length).setValues([row]);
    else sheet.appendRow(row);
    return { ok: true, room: room, revision: revision, updatedAt: updatedAt };
  } finally {
    lock.releaseLock();
  }
}

function handleLoad_(req) {
  var room = validateRoom_(req.room);
  var sheet = getSheet_();
  var found = findRow_(sheet, room);
  if (!found) return { ok: true, room: room, revision: 0, updatedAt: null, data: null };
  var count = Number(found.values[3]) || 0;
  var json = found.values.slice(4, 4 + count).join('');
  var data;
  try {
    data = JSON.parse(json);
  } catch (e) {
    throw new Error('broken_data');
  }
  return {
    ok: true,
    room: room,
    revision: Number(found.values[2]) || 0,
    updatedAt: String(found.values[1]),
    data: data
  };
}

function route_(action, req) {
  if (action === 'save') return handleSave_(req);
  if (action === 'load') return handleLoad_(req);
  if (action === 'ping') return { ok: true, service: 'trpg-battle-sync', version: 1 };
  throw new Error('unknown_action');
}

/** GET: ?action=ping | ?action=load&room=xxxx */
function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    return jsonOut_(route_(p.action || 'ping', { room: p.room }));
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message || err) });
  }
}

/** POST: 本文 JSON {action:'save', room, data} (text/plain で受ける) */
function doPost(e) {
  try {
    var body = e && e.postData && e.postData.contents;
    if (!body) throw new Error('empty_body');
    var req;
    try {
      req = JSON.parse(body);
    } catch (parseErr) {
      throw new Error('invalid_json');
    }
    if (!req || typeof req !== 'object') throw new Error('invalid_json');
    return jsonOut_(route_(req.action, req));
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message || err) });
  }
}
