// Предобработка входящих MQTT: только топики устройств из конфигурации,
// payload → объект / число / boolean / строка, ограничение размера.
// Выход → «Данные MQTT» (поток «Устройства») с msg.keys — ключами точек этого топика.
// @include _common

const MAX_PAYLOAD = 64 * 1024;
const nr = global.get('nr');
if (!nr || !msg.topic) return null;

let keys = nr.byTopic[msg.topic] || [];
for (const w of nr.wildcards) {
  if (topicMatches(w.topic, msg.topic)) keys = keys.concat(w.keys);
}
if (!keys.length) return null;

let payload = msg.payload;
if (Buffer.isBuffer(payload)) payload = payload.toString();
if (typeof payload === 'string') {
  if (payload.length > MAX_PAYLOAD) {
    node.warn(`${msg.topic}: payload больше ${MAX_PAYLOAD} байт — пропущено`);
    return null;
  }
  const s = payload.trim();
  if (/^[{[]/.test(s) || /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(s) || s === 'true' || s === 'false' || s === 'null') {
    try {
      payload = JSON.parse(s);
    } catch (e) {
      node.warn(`${msg.topic}: некорректный JSON (${e.message})`);
      return null;
    }
  } else {
    payload = s;
  }
}
return { topic: msg.topic, payload, keys, retain: msg.retain === true };
