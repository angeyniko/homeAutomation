// utils/deviceModel.js
// Форма редактора устройства ↔ описание устройства в devices.json (Node-RED).
//   toForm(device)  — описание → черновик формы (числа строками, map — JSON-текстом)
//   fromForm(form)  — черновик → описание; поля, которых нет в форме (_comment, qos, retain…),
//                     переносятся из исходного описания без изменений
//   checkForm(form, { pointOwners, rooms, originalId }) — ошибки, которые видны до отправки
// Те же правила проверяет Node-RED (functions/_devices.js); здесь — только чтобы подсказать сразу.

export const NAME_RE = /^[^\s|]{1,64}$/;
export const REQUESTS = [
  { value: 'sensors', label: 'Датчик' },
  { value: 'setpoints', label: 'Уставка' },
  { value: 'system', label: 'Состояние' },
];
export const TYPES = [
  { value: 'num', label: 'Число' },
  { value: 'bool', label: 'Да/нет' },
  { value: 'str', label: 'Текст' },
];

const DEVICE_NUM = ['timeoutSec'];
const POINT_NUM = ['decimals', 'deadband', 'scale', 'offset', 'republishSec', 'min', 'max'];
const POINT_STR = ['item_name', 'request', 'room', 'type', 'topic', 'path'];

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v === undefined || v === null ? '' : String(v));
const jsonText = (v) => (isObj(v) ? JSON.stringify(v) : '');

export function emptyPoint(room = '') {
  return toPoint({ item_name: '', room });
}

function toPoint(p) {
  const src = isObj(p) ? p : {};
  const f = { _orig: clone(src) };
  for (const k of POINT_STR) f[k] = str(src[k]);
  for (const k of POINT_NUM) f[k] = str(src[k]);
  if (!f.request) f.request = 'sensors';
  if (!f.type) f.type = 'num';
  f.map = jsonText(src.map);
  const set = src.set === true ? {} : src.set;
  f.setOn = isObj(set);
  f.setTopic = str(set?.topic);
  f.setField = str(set?.field);
  f.setMap = jsonText(set?.map);
  f.setEcho = set?.echo === true;
  return f;
}

export function toForm(device) {
  const d = isObj(device) ? device : {};
  const f = { _orig: clone(d) };
  f.id = str(d.id);
  f.title = str(d.title);
  f.topic = str(d.topic);
  f.room = str(d.room);
  f.timeoutSec = str(d.timeoutSec);
  f.notifyOffline = d.notifyOffline === undefined ? 'default' : d.notifyOffline === false ? 'off' : 'on';
  f.connectItem = str(d.connectItem);
  f.pollOn = isObj(d.poll);
  f.pollTopic = str(d.poll?.topic);
  f.pollPayload = str(d.poll?.payload);
  f.pollIntervalSec = str(d.poll?.intervalSec);
  f.points = (Array.isArray(d.points) ? d.points : []).map(toPoint);
  return f;
}

export function emptyForm(room = '') {
  const f = toForm({});
  f.room = room;
  f.points = [emptyPoint()];
  return f;
}

function numOrText(v) {
  const t = String(v).trim();
  return t !== '' && Number.isFinite(Number(t)) ? Number(t) : t;
}

function parseJson(text, where, errors) {
  const t = String(text || '').trim();
  if (!t) return undefined;
  try {
    const v = JSON.parse(t);
    if (!isObj(v)) throw new Error('нужен объект');
    return v;
  } catch (e) {
    errors.push(`${where}: map — не объект JSON (пример: {"ON": true, "OFF": false})`);
    return undefined;
  }
}

// Записывает в obj[k] значение или удаляет ключ, если поле пустое
function put(obj, k, v) {
  if (v === undefined || v === '') delete obj[k];
  else obj[k] = v;
}

function fromPoint(f, where, errors) {
  const p = clone(f._orig) || {};
  for (const k of POINT_STR) put(p, k, String(f[k] || '').trim());
  // По умолчанию sensors и num — не пишем их, чтобы файл оставался коротким, если их не было
  if (p.request === 'sensors' && f._orig?.request === undefined) delete p.request;
  if (p.type === 'num' && f._orig?.type === undefined) delete p.type;
  for (const k of POINT_NUM) put(p, k, String(f[k] ?? '').trim() === '' ? undefined : numOrText(f[k]));
  put(p, 'map', parseJson(f.map, where, errors));
  if (f.setOn) {
    const s = isObj(f._orig?.set) ? clone(f._orig.set) : {};
    put(s, 'topic', String(f.setTopic || '').trim());
    put(s, 'field', String(f.setField || '').trim());
    put(s, 'map', parseJson(f.setMap, `${where}, запись`, errors));
    if (f.setEcho) s.echo = true;
    else delete s.echo;
    p.set = s;
  } else {
    delete p.set;
  }
  return p;
}

// → { device, errors } — errors: ошибки разбора полей (JSON в map, числа)
export function fromForm(f) {
  const errors = [];
  const d = clone(f._orig) || {};
  put(d, 'id', String(f.id || '').trim());
  put(d, 'title', String(f.title || '').trim());
  put(d, 'topic', String(f.topic || '').trim());
  put(d, 'room', String(f.room || '').trim());
  for (const k of DEVICE_NUM) put(d, k, String(f[k] ?? '').trim() === '' ? undefined : numOrText(f[k]));
  if (f.notifyOffline === 'on') d.notifyOffline = true;
  else if (f.notifyOffline === 'off') d.notifyOffline = false;
  else delete d.notifyOffline;
  put(d, 'connectItem', String(f.connectItem || '').trim());
  if (f.pollOn) {
    const poll = isObj(f._orig?.poll) ? clone(f._orig.poll) : {};
    put(poll, 'topic', String(f.pollTopic || '').trim());
    put(poll, 'payload', f.pollPayload === '' ? undefined : f.pollPayload);
    put(poll, 'intervalSec', String(f.pollIntervalSec ?? '').trim() === '' ? undefined : numOrText(f.pollIntervalSec));
    d.poll = poll;
  } else {
    delete d.poll;
  }
  d.points = (f.points || []).map((p, i) => fromPoint(p, `точка ${p.item_name || `#${i + 1}`}`, errors));
  // Ключи по порядку: id, title, topic, room… — как в примерах devices.json
  const order = ['id', 'title', 'topic', 'room', 'timeoutSec', 'notifyOffline', 'connectItem', 'poll', 'points'];
  const sorted = {};
  for (const k of order) if (k in d) sorted[k] = d[k];
  for (const k of Object.keys(d)) if (!(k in sorted)) sorted[k] = d[k];
  return { device: sorted, errors };
}

// Ошибки, из-за которых Node-RED пропустит устройство или точку
export function checkForm(f, { pointOwners = {}, rooms = {}, originalId = null, existingIds = [] } = {}) {
  const errors = [];
  const id = String(f.id || '').trim();
  if (!id) errors.push('Укажите id устройства');
  else if (!NAME_RE.test(id)) errors.push('id: без пробелов и «|», до 64 символов');
  else if (id !== originalId && existingIds.includes(id)) errors.push(`Устройство ${id} уже есть`);
  if (!String(f.topic || '').trim()) errors.push('Укажите MQTT-топик устройства');
  else if (/[+#]/.test(f.topic) && f.points.some((p) => p.setOn && !String(p.setTopic || '').trim())) {
    errors.push('Топик с + или #: для записи укажите set.topic явно');
  }
  const seen = new Set();
  f.points.forEach((p, i) => {
    const where = `Точка ${p.item_name || `#${i + 1}`}`;
    const name = String(p.item_name || '').trim();
    const room = String(p.room || '').trim() || String(f.room || '').trim();
    if (!name) errors.push(`${where}: укажите item_name`);
    else if (!NAME_RE.test(name)) errors.push(`${where}: item_name без пробелов и «|»`);
    if (!room) errors.push(`${where}: выберите комнату (у устройства или у точки)`);
    else if (room !== 'common' && !rooms[room]) errors.push(`${where}: комнаты ${room} нет — добавьте её на экране «Устройства»`);
    if (p.request === 'setpoints' && name && !/^s/.test(name)) errors.push(`${where}: имя уставки начинается с «s» (sTemp01)`);
    for (const k of POINT_NUM) {
      const v = String(p[k] ?? '').trim();
      if (v !== '' && !Number.isFinite(Number(v))) errors.push(`${where}: ${k} — не число`);
    }
    if (!name || !room) return;
    const key = `${p.request}|${room}|${name}`;
    if (seen.has(key)) errors.push(`${where}: повтор в этом устройстве`);
    seen.add(key);
    const owner = pointOwners[key];
    if (owner && owner !== originalId) errors.push(`${where}: такая точка уже есть у устройства ${owner}`);
  });
  if (!f.points.length) errors.push('Добавьте хотя бы одну точку');
  const t = String(f.timeoutSec ?? '').trim();
  if (t !== '' && !Number.isFinite(Number(t))) errors.push('Таймаут — не число');
  return errors;
}
