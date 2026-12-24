/**
 * クトゥルフTRPG 戦闘可視化ページ用 GAS 雛形 (Phase1)
 *
 * スプレッドシートに戦闘状態 JSON を保存・読込するウェブアプリ。
 * 実デプロイ前に README の「GAS / スプレッドシート連携」を確認すること。
 *
 * 運用: よこふぉりあと同じスプレッドシートを使うが、よこふぉりあの GAS とは別の
 * スタンドアロン Apps Script プロジェクトとしてデプロイする (doGet/doPost の競合回避)。
 * よこふぉりあ側の GAS にこのコードを混ぜないこと。
 *
 * スクリプトプロパティ (必須。コードに実ID・キーを書かない):
 *   SPREADSHEET_ID : 保存先 (よこふぉりあと同じ) スプレッドシートの ID。
 *   BATTLE_KEY     : 共有キー。リクエストの key と一致しないと拒否する。
 *
 * シート (同じスプレッドシート内に無ければ末尾へ自動作成。これ以外のシートには触れない):
 *   battle_state   : 戦闘IDごとの最新状態 (1戦闘 = 1行)
 *   battle_history : 保存のたびに追記するバックアップ
 */

var SHEET_STATE = 'battle_state';
var SHEET_HISTORY = 'battle_history';
var CHUNK_SIZE = 45000; // セル上限 50,000 文字に余裕を持たせた分割単位
var MAX_CHUNKS = 20;
var STATE_HEADERS = ['battle_id', 'updated_at', 'revision', 'chunk_count'];
var HISTORY_HEADERS = ['saved_at', 'battle_id', 'revision', 'chunk_count'];
var ENABLE_HISTORY = true;
var SERVICE_VERSION = 1;
var PROP_SPREADSHEET_ID = 'SPREADSHEET_ID';
var PROP_BATTLE_KEY = 'BATTLE_KEY';

/** 応答の error に載せるコードと、人が読むための message を併せ持つエラー。 */
function appError_(code, message) {
  var err = new Error(code);
  err.userMessage = message;
  return err;
}

function buildHeaders_(base) {
  var headers = base.slice();
  for (var i = 1; i <= MAX_CHUNKS; i++) headers.push('state_json_' + i);
  return headers;
}

function requireProperty_(name) {
  var value = PropertiesService.getScriptProperties().getProperty(name);
  if (typeof value !== 'string' || value.trim() === '') {
    throw appError_(
      'missing_script_property:' + name,
      'スクリプトプロパティ ' + name + ' が未設定です。Apps Script の「プロジェクトの設定 → スクリプト プロパティ」で設定してください。'
    );
  }
  return value.trim();
}

function getSpreadsheet_() {
  var id = requireProperty_(PROP_SPREADSHEET_ID);
  try {
    return SpreadsheetApp.openById(id);
  } catch (e) {
    throw appError_(
      'spreadsheet_open_failed',
      'SPREADSHEET_ID のスプレッドシートを開けません。ID と、デプロイしたアカウントの編集権限を確認してください。'
    );
  }
}

function sameHeaders_(actual, expected) {
  for (var i = 0; i < expected.length; i++) {
    if (String(actual[i]) !== expected[i]) return false;
  }
  return true;
}

/**
 * 専用シートを取得する。無ければ末尾に作成して見出しを書く。
 * 同名シートが別用途 (見出し不一致) の場合は上書きせずエラーにする。
 */
function getSheet_(name, baseHeaders) {
  var ss = getSpreadsheet_();
  var headers = buildHeaders_(baseHeaders);
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name, ss.getNumSheets());
    sheet.appendRow(headers);
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    return sheet;
  }
  var firstRow = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
  if (!sameHeaders_(firstRow, headers)) {
    throw appError_(
      'sheet_header_mismatch:' + name,
      'シート ' + name + ' の見出しが想定と異なるため書き込みを中止しました。別用途の同名シートが無いか確認してください。'
    );
  }
  return sheet;
}

/** 初回に手動実行してシートと見出し行を作成する (任意。保存時にも自動作成される)。 */
function setupSheets() {
  getSheet_(SHEET_STATE, STATE_HEADERS);
  getSheet_(SHEET_HISTORY, HISTORY_HEADERS);
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function errorOut_(err) {
  var out = { ok: false, error: String(err && err.message || err) };
  if (err && err.userMessage) out.message = err.userMessage;
  return jsonOut_(out);
}

function checkKey_(key) {
  var expected = requireProperty_(PROP_BATTLE_KEY);
  if (key !== expected) throw new Error('unauthorized');
}

function validateBattleId_(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new Error('invalid_battle_id');
  }
  return id;
}

function splitChunks_(text) {
  var chunks = [];
  for (var i = 0; i < text.length; i += CHUNK_SIZE) chunks.push(text.slice(i, i + CHUNK_SIZE));
  if (chunks.length > MAX_CHUNKS) throw new Error('state_too_large');
  return chunks;
}

/** 先頭の ' でスプレッドシートの自動変換 (数式・数値・日付) を防ぐ。読込時は ' が除かれた値になる。 */
function asText_(value) {
  return value === '' ? '' : "'" + value;
}

function padChunks_(chunks) {
  var row = chunks.map(asText_);
  while (row.length < MAX_CHUNKS) row.push('');
  return row;
}

/** battle_id 列から対象行 (1始まりの行番号) を探す。見つからなければ null。 */
function findRow_(sheet, battleId) {
  var values = sheet.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][0]) === battleId) return { rowNumber: r + 1, values: values[r] };
  }
  return null;
}

function handleSave_(req) {
  checkKey_(req.key);
  var battleId = validateBattleId_(req.id);
  if (!req.state || typeof req.state !== 'object') throw new Error('invalid_state');
  var json = JSON.stringify(req.state);
  var chunks = splitChunks_(json);

  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getSheet_(SHEET_STATE, STATE_HEADERS);
    var found = findRow_(sheet, battleId);
    var currentRevision = found ? Number(found.values[2]) || 0 : 0;
    if (req.baseRevision !== undefined && req.baseRevision !== null && Number(req.baseRevision) !== currentRevision) {
      throw new Error('conflict');
    }
    var revision = currentRevision + 1;
    var updatedAt = new Date().toISOString();
    var row = [asText_(battleId), asText_(updatedAt), revision, chunks.length].concat(padChunks_(chunks));
    if (found) {
      sheet.getRange(found.rowNumber, 1, 1, row.length).setValues([row]);
    } else {
      sheet.appendRow(row);
    }
    if (ENABLE_HISTORY) {
      var history = getSheet_(SHEET_HISTORY, HISTORY_HEADERS);
      history.appendRow([asText_(updatedAt), asText_(battleId), revision, chunks.length].concat(padChunks_(chunks)));
    }
    return { ok: true, battleId: battleId, revision: revision, updatedAt: updatedAt };
  } finally {
    lock.releaseLock();
  }
}

function handleLoad_(req) {
  checkKey_(req.key);
  var battleId = validateBattleId_(req.id);
  var sheet = getSheet_(SHEET_STATE, STATE_HEADERS);
  var found = findRow_(sheet, battleId);
  if (!found) throw new Error('not_found');
  var count = Number(found.values[3]) || 0;
  var json = found.values.slice(4, 4 + count).join('');
  var state;
  try {
    state = JSON.parse(json);
  } catch (e) {
    throw new Error('broken_state');
  }
  return {
    ok: true,
    battleId: battleId,
    revision: Number(found.values[2]) || 0,
    updatedAt: String(found.values[1]),
    state: state
  };
}

function route_(action, req) {
  if (action === 'save') return handleSave_(req);
  if (action === 'load') return handleLoad_(req);
  if (action === 'ping') return { ok: true, service: 'trpg-battle', version: SERVICE_VERSION };
  throw new Error('unknown_action');
}

/** GET: ?action=ping | ?action=load&id=xxx&key=yyy */
function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    return jsonOut_(route_(p.action || 'ping', { id: p.id, key: p.key }));
  } catch (err) {
    return errorOut_(err);
  }
}

/** POST: 本文 JSON {action: 'save'|'load', id, key, state?, baseRevision?} (text/plain で受ける) */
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
    return errorOut_(err);
  }
}
