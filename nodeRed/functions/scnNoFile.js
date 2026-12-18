// Ошибка чтения файла сценариев. Нет файла (ENOENT) — обычная ситуация: сценариев ещё нет
// или они придут с сервера. Остальные ошибки — в отладку.
// Файла режимов нет — режимы придут с сервера; статус узла не трогаем.
const e = msg.error || {};
const missing = e.code === 'ENOENT' || /ENOENT/.test(String(e.message));
if (msg.topic === 'modes/file') return missing ? null : msg;
if (missing) {
  node.status({ fill: 'grey', shape: 'ring', text: 'файла сценариев нет — ждём сервер' });
  return null;
}
node.status({ fill: 'red', shape: 'ring', text: 'ошибка чтения файла сценариев' });
return msg;
