// Команда с сервера (post setpoints / system от приложения или Telegram-бота) → MQTT устройства.
// Вход: msg.payload — сообщение сервера { type: 'post', request, name, payload }.
//   setpoints: payload { room, key: 'Temp', setKey: 'sTemp01', value }
//   system:    payload { room, item_name, value, value_type }
// Точка ищется по request|room|item_name; чужие точки (Modbus, без записи) пропускаются.
// Значение: проверка min/max → обратный пересчёт (−offset, ÷scale) → set.map (или обратный map) →
// set.field ? { [field]: значение } : значение.
// ИК-точка (ir): значение → имя кода (карта или шаблон temp{value}) → код из global irCodes (файл
// ir_codes.json) → { [ir.send]: код } в топик передатчика; нет кода — команда пропущена с замечанием.
// Выход 1 → «В MQTT»; выход 2 → «В сервер» (только set.echo: устройство не присылает состояние само).
// @include _common

const nr = global.get('nr');
const m = msg.payload;
if (!nr || !m || typeof m !== 'object' || m.type !== 'post') return null;
if (m.request !== 'setpoints' && m.request !== 'system') return null;

const p = m.payload || {};
const room = firstOf(p.room);
const item = m.request === 'setpoints'
  ? (p.setKey || p.item_name || (p.key !== undefined ? `s${p.key}` : null))
  : (p.item_name || p.key || null);
const point = nr.points[itemKey(m.request, room, item)];
if (!point) return null;

const where = `${point.device}/${point.item_name}`;
if (!point.set) {
  node.warn(`${where}: запись не настроена (нет set) — команда пропущена`);
  return null;
}

let value = p.value !== undefined ? p.value : p.item_value;
if (point.type === 'bool') {
  value = toBool(value);
  if (value === null) {
    node.warn(`${where}: ожидается ON/OFF, получено ${JSON.stringify(p.value)}`);
    return null;
  }
} else if (point.type === 'num') {
  value = Number(value);
  if (!Number.isFinite(value)) {
    node.warn(`${where}: ожидается число, получено ${JSON.stringify(p.value)}`);
    return null;
  }
  if ((point.min !== null && value < point.min) || (point.max !== null && value > point.max)) {
    node.warn(`${where}: ${value} вне диапазона ${point.min ?? '…'}..${point.max ?? '…'} — команда пропущена`);
    return null;
  }
}

// ИК-передатчик: выученный код вместо значения
if (point.ir) {
  const name = irCodeFor(point, value);
  const code = name && ((global.get('irCodes') || {})[point.device] || {})[name];
  if (!code) {
    const why = name ? `ИК-код «${name}» не выучен (приложение: Устройства → ИК-коды)` : `для значения ${JSON.stringify(value)} нет ИК-кода в ir`;
    node.warn(`${where}: ${why} — команда пропущена`);
    node.status({ fill: 'red', shape: 'ring', text: `${where}: нет кода ${name || value}` });
    return null;
  }
  getState().last[point.key] = { value, ts: Date.now() };
  node.status({ fill: 'blue', shape: 'dot', text: `${where} ← ИК ${name}` });
  return [
    { topic: point.set.topic, payload: { [point.set.field]: code }, qos: point.set.qos, retain: false },
    { payload: postFor(nr, point, value) },
  ];
}

// Значение для устройства
let raw = value;
if (point.type === 'num') {
  raw = (value - point.offset) / point.scale;
  if (point.decimals !== null) raw = Number(raw.toFixed(point.decimals));
}
if (point.set.map) {
  if (Object.prototype.hasOwnProperty.call(point.set.map, String(raw))) raw = point.set.map[String(raw)];
} else if (point.map) {
  // Обратный map: {"ON": true, "OFF": false} → true ↦ "ON"
  const back = Object.keys(point.map).find((k) => point.map[k] === raw);
  if (back !== undefined) raw = back;
}
const payload = point.set.field ? { [point.set.field]: raw } : raw;

const mqttMsg = { topic: point.set.topic, payload, qos: point.set.qos, retain: point.set.retain };
let echo = null;
if (point.set.echo) {
  getState().last[point.key] = { value, ts: Date.now() };
  echo = { payload: postFor(nr, point, value) };
}
node.status({ fill: 'blue', shape: 'dot', text: `${where} ← ${JSON.stringify(raw)}` });
return [mqttMsg, echo];
