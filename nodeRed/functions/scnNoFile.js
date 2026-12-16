// Ошибка чтения файла сценариев. Нет файла (ENOENT) — обычная ситуация: сценариев ещё нет
// или они придут с сервера. Остальные ошибки — в отладку.
const e = msg.error || {};
if (e.code === 'ENOENT' || /ENOENT/.test(String(e.message))) {
  node.status({ fill: 'grey', shape: 'ring', text: 'файла сценариев нет — ждём сервер' });
  return null;
}
node.status({ fill: 'red', shape: 'ring', text: 'ошибка чтения файла сценариев' });
return msg;
