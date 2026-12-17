// Предобработка входящих MQTT: топики устройств из конфигурации,
// payload → объект / число / boolean / строка, ограничение размера.
// Выход 1 → «Данные MQTT» (поток «Устройства») с msg.keys — ключами точек этого топика.
// Выход 2 → «Поиск устройств»: пока идёт поиск (global scanUntil), топики, которых нет в devices.json.
// @include _common

const MAX_PAYLOAD = 64 * 1024;
const MAX_BRIDGE = 2 * 1024 * 1024; // zigbee2mqtt/bridge/devices — список всех устройств, бывает большим
const nr = global.get('nr');
if (!nr || !msg.topic) return null;

let keys = nr.byTopic[msg.topic] || [];
for (const w of nr.wildcards) {
  if (topicMatches(w.topic, msg.topic)) keys = keys.concat(w.keys);
}
const scan = !keys.length && scanActive();
if (!keys.length && !scan) return null;

const limit = scan && /\/bridge\/devices$/.test(msg.topic) ? MAX_BRIDGE : MAX_PAYLOAD;
let payload = msg.payload;
if (Buffer.isBuffer(payload)) payload = payload.toString();
if (typeof payload === 'string') {
  if (payload.length > limit) {
    if (!scan) node.warn(`${msg.topic}: payload больше ${limit} байт — пропущено`);
    return null;
  }
  const s = payload.trim();
  if (/^[{[]/.test(s) || /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(s) || s === 'true' || s === 'false' || s === 'null') {
    try {
      payload = JSON.parse(s);
    } catch (e) {
      if (!scan) {
        node.warn(`${msg.topic}: некорректный JSON (${e.message})`);
        return null;
      }
      payload = s;
    }
  } else {
    payload = s;
  }
}
if (scan) return [null, { topic: msg.topic, payload, retain: msg.retain === true }];
return [{ topic: msg.topic, payload, keys, retain: msg.retain === true }, null];
