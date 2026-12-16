// Данные устройства (MQTT) → стандартные post для сервера.
// Вход: { topic, payload (объект, число или строка), keys: [ключи точек этого топика] } от «Коммуникаций».
// Для каждой точки: значение по path → map → тип (num: ×scale +offset, decimals) →
// отправка, если значение изменилось больше deadband или прошло republishSec с прошлой отправки.
// Выход 1: массив post (по одному сообщению на точку) → «В сервер».
// Выход 2: все значения сообщения без deadband { topic: 'values', payload: [{ key, value }], ts } →
// движок сценариев (ему нужны текущие значения и время последних данных).
// @include _common

const nr = global.get('nr');
if (!nr || !Array.isArray(msg.keys)) return null;
const st = getState();
const now = Date.now();
const out = [];
const values = [];

function convert(point, raw) {
  let v = raw;
  if (point.map) {
    const k = typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
    if (Object.prototype.hasOwnProperty.call(point.map, k)) v = point.map[k];
  }
  if (v === null || v === undefined) return undefined;
  if (point.type === 'bool') {
    const b = toBool(v);
    return b === null ? undefined : b;
  }
  if (point.type === 'num') {
    if (v === '' || typeof v === 'object') return undefined;
    let n = typeof v === 'boolean' ? Number(v) : Number(v);
    if (!Number.isFinite(n)) return undefined;
    n = n * point.scale + point.offset;
    if (point.decimals !== null) n = Number(n.toFixed(point.decimals));
    return n;
  }
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function changed(point, value, last) {
  if (!last) return true;
  if (point.republishMs > 0 && now - last.ts >= point.republishMs) return true;
  if (point.type === 'num' && typeof last.value === 'number') {
    return point.deadband > 0 ? Math.abs(value - last.value) >= point.deadband : value !== last.value;
  }
  return value !== last.value;
}

for (const key of msg.keys) {
  const point = nr.points[key];
  if (!point) continue;
  st.seen[point.device] = now;
  const value = convert(point, getPath(msg.payload, point.path));
  if (value === undefined) continue;
  values.push({ key, value });
  if (!changed(point, value, st.last[key])) continue;
  st.last[key] = { value, ts: now };
  out.push({ payload: postFor(nr, point, value) });
}

const toScenarios = values.length ? { topic: 'values', payload: values, ts: now } : null;
if (!out.length) return [null, toScenarios];
node.status({ fill: 'green', shape: 'dot', text: `${new Date(now).toLocaleTimeString('ru-RU')} → ${out.length}` });
return [out, toScenarios];
