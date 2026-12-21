// ── Общие помощники: сборщик build.js вставляет этот файл в функции, где есть строка включения ──

// Значение по пути «a.b.0» в объекте; пустой путь — весь объект
function getPath(obj, path) {
  if (path === null || path === undefined || path === '') return obj;
  let cur = obj;
  for (const part of String(path).split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

// ON/OFF в boolean: true/false, 1/0, 'ON'/'OFF', 'true'/'false', 'open'/'closed'; иначе null
function toBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 0 ? false : (v === 1 ? true : null);
  const s = String(v === null || v === undefined ? '' : v).trim().toLowerCase();
  if (['on', 'true', '1', 'open', 'yes'].includes(s)) return true;
  if (['off', 'false', '0', 'closed', 'close', 'no'].includes(s)) return false;
  return null;
}

// Файл устройств: NR_DEVICES_FILE, иначе путь по умолчанию
function devicesFilePath() {
  return env.get('NR_DEVICES_FILE') || '/home/webApp/nodered/devices.json';
}

// Путь к копии сценариев: NR_SCENARIOS_FILE, иначе scenarios.json рядом с devices.json.
// Одна функция для узла «Путь к файлу сценариев» и движка: сервер может прислать сценарии
// раньше, чем отработает узел пути, и копия должна записаться и в этом случае.
function scenariosFilePath() {
  return env.get('NR_SCENARIOS_FILE') || `${devicesFilePath().replace(/[^/]*$/, '')}scenarios.json`;
}

// Файл режимов работы (копия режимов сервера): env NR_MODES_FILE, иначе modes.json рядом с devices.json
function modesFilePath() {
  return env.get('NR_MODES_FILE') || `${devicesFilePath().replace(/[^/]*$/, '')}modes.json`;
}

// Выученные ИК-коды: NR_IR_CODES_FILE, иначе ir_codes.json рядом с devices.json.
// { "<id устройства>": { "<имя кода>": "<код>" } } — пишет узел «ИК-коды» (обучение из приложения).
function irCodesFilePath() {
  return env.get('NR_IR_CODES_FILE') || `${devicesFilePath().replace(/[^/]*$/, '')}ir_codes.json`;
}

// Имя ИК-кода для значения точки (null — для значения кода нет)
function irCodeFor(point, value) {
  if (!point.ir) return null;
  if (point.ir.map) {
    const name = point.ir.map[String(value)];
    return name === undefined ? null : name;
  }
  if (point.type === 'num' && !Number.isInteger(value)) return null;
  return point.ir.template.replace('{value}', String(value));
}

// Рабочая копия devices.json — последний удачно разобранный файл (рядом с ним)
function lastGoodFilePath() {
  return devicesFilePath().replace(/(\.json)?$/, '.last-good.json');
}

// Короткий хеш строки (FNV-1a, 32 бита) — версия описания устройств, изменился ли файл
function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// Vue присылает room и как строку, и как массив из одного элемента
function firstOf(v) {
  return Array.isArray(v) ? v[0] : v;
}

// Ключ точки — как ключ очереди сервера: request|room|item_name
function itemKey(request, room, item) {
  return `${request}|${room}|${item}`;
}

// Совпадение топика с шаблоном MQTT (+ — один уровень, # — остаток)
function topicMatches(pattern, topic) {
  const p = String(pattern).split('/');
  const t = String(topic).split('/');
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '#') return true;
    if (i >= t.length) return false;
    if (p[i] !== '+' && p[i] !== t[i]) return false;
  }
  return p.length === t.length;
}

// Сообщение серверу с данными точки (формат handlePostNodeRED, rules.md «Правила для NodeRED»)
function postFor(nr, point, value) {
  const room = nr.rooms[point.room] || {};
  const payload = { room: point.room, item_name: point.item_name, item_value: value, item_type: point.itemType };
  if (room.title) payload.title = room.title;
  if (room.group) payload.group = room.group;
  return { type: 'post', request: point.request, name: nr.dID, payload };
}

// Состояние потока «Устройства»: последние отправленные значения, связь с устройствами
function getState() {
  let st = flow.get('state');
  if (!st) {
    st = { last: {}, seen: {}, offline: {}, polled: {}, startedAt: Date.now() };
    flow.set('state', st);
  }
  return st;
}

// Поиск устройств (вкладка «5. Поиск устройств»): пока он идёт, к подпискам устройств добавляются
// шаблоны поиска (global scanTopics до global scanUntil). Подписки пересобираются при перечитывании
// devices.json и переподключении к брокеру — шаблоны поиска при этом не теряются.
function scanActive() {
  return (global.get('scanUntil') || 0) > Date.now();
}
function withScanTopics(topics) {
  const extra = scanActive() ? (global.get('scanTopics') || []) : [];
  return [...new Set([...(topics || []), ...extra])];
}
