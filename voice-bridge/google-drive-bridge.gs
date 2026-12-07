/**
 * Google Apps Script Web App — Permanent Audio Archive Bridge for gog folder.
 * Deploy as: Web App -> Execute as: Me -> Who has access: Anyone.
 * Folder ID: 15uEfdz6l_SiG5Gr5wKhTI7ClUFI3F5G1
 */
const FOLDER_ID = '15uEfdz6l_SiG5Gr5wKhTI7ClUFI3F5G1';
const BRIDGE_TOKEN = 'REPLACE_WITH_SECRET_TOKEN';

function safeFileName(key) {
  return String(key || '').replace(/[^a-zA-Z0-9:_-]/g, '_').replace(/:/g, '__') + '.json';
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  const token = e?.parameter?.token || '';
  const key = e?.parameter?.key || '';
  if (token !== BRIDGE_TOKEN || !key) return jsonOut({ found: false, error: 'unauthorized' });
  const folder = DriveApp.getFolderById(FOLDER_ID);
  const files = folder.getFilesByName(safeFileName(key));
  if (!files.hasNext()) return jsonOut({ found: false });
  const file = files.next();
  return ContentService.createTextOutput(file.getBlob().getDataAsString('UTF-8')).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  let body;
  try { body = JSON.parse(e?.postData?.contents || '{}'); } catch (_) { return jsonOut({ ok: false, error: 'bad_json' }); }
  if (body.token !== BRIDGE_TOKEN || !body.key || !body.dataBase64) return jsonOut({ ok: false, error: 'unauthorized' });
  const folder = DriveApp.getFolderById(FOLDER_ID);
  const name = safeFileName(body.key);
  const existing = folder.getFilesByName(name);
  if (existing.hasNext()) return jsonOut({ ok: true, existed: true });
  const payload = JSON.stringify({
    found: true,
    key: body.key,
    contentType: body.contentType || 'audio/mpeg',
    engine: body.engine || '',
    model: body.model || '',
    dataBase64: body.dataBase64
  });
  folder.createFile(name, payload, 'application/json');
  return jsonOut({ ok: true, created: true });
}
