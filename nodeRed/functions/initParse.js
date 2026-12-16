// Разбор devices.json → global 'nr' (формат — README.md, раздел 3).
// Неверное устройство или точка пропускаются с предупреждением, остальные работают.
// global 'nr' = { dID, rooms, devices: {id: устройство}, points: {ключ: точка},
//                 byTopic: {топик: [ключи]}, wildcards: [{topic, keys}], topics: [...], loadedAt }
// Выход — сводка { dID, devices, points, topics, warnings } для потоков «Устройства» и «Коммуникации».
// @include _common

const DID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_RE = /^[^\s|]{1,64}$/;
const REQUESTS = ['sensors', 'setpoints', 'system'];
const TYPES = ['num', 'bool', 'str'];
const ITEM_TYPES = { num: 'num', bool: 'bool', str: 'str' };

const warnings = [];
const num = (v, d) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

let cfg = msg.payload;
if (typeof cfg === 'string' || Buffer.isBuffer(cfg)) {
  try {
    cfg = JSON.parse(cfg.toString());
  } catch (e) {
    node.status({ fill: 'red', shape: 'ring', text: 'ошибка JSON' });
    node.error(`devices.json: некорректный JSON (${e.message})`, msg);
    return null;
  }
}
if (!cfg || typeof cfg !== 'object' || !DID_RE.test(String(cfg.dID || ''))) {
  node.status({ fill: 'red', shape: 'ring', text: 'нет dID' });
  node.error('devices.json: dID обязателен (латиница, цифры, _ и -, до 64 символов)', msg);
  return null;
}

const defaults = cfg.defaults || {};
const rooms = cfg.rooms && typeof cfg.rooms === 'object' ? cfg.rooms : {};
const devices = {};
const points = {};
const byTopic = {};
const wildcards = [];
const hasWildcard = (t) => /[+#]/.test(t);

function addTopic(topic, key) {
  if (hasWildcard(topic)) {
    let w = wildcards.find((x) => x.topic === topic);
    if (!w) wildcards.push(w = { topic, keys: [] });
    w.keys.push(key);
  } else {
    (byTopic[topic] = byTopic[topic] || []).push(key);
  }
}

function normSet(set, topic, where) {
  if (!set) return null;
  const s = set === true ? {} : set;
  const t = s.topic || `${topic}/set`;
  if (hasWildcard(t)) {
    warnings.push(`${where}: в set.topic нельзя + и # — запись отключена`);
    return null;
  }
  return {
    topic: t,
    field: s.field === undefined ? null : s.field,
    map: s.map && typeof s.map === 'object' ? s.map : null,
    qos: [0, 1, 2].includes(s.qos) ? s.qos : 1,
    retain: s.retain === true,
    echo: s.echo === true,
  };
}

function normPoll(poll, topic, where) {
  if (!poll) return null;
  const t = poll.topic || `${topic}/get`;
  if (hasWildcard(t)) {
    warnings.push(`${where}: в poll.topic нельзя + и # — опрос отключён`);
    return null;
  }
  return { topic: t, payload: poll.payload === undefined ? '' : poll.payload, intervalMs: Math.max(5, num(poll.intervalSec, 60)) * 1000 };
}

(Array.isArray(cfg.devices) ? cfg.devices : []).forEach((d, i) => {
  const where = `устройство ${d && d.id ? d.id : `#${i + 1}`}`;
  if (!d || typeof d !== 'object' || !d.id || !d.topic) {
    warnings.push(`${where}: нужны id и topic — пропущено`);
    return;
  }
  if (devices[d.id]) {
    warnings.push(`${where}: повтор id — пропущено`);
    return;
  }
  const dev = {
    id: String(d.id),
    title: d.title || String(d.id),
    topic: String(d.topic),
    room: d.room,
    poll: normPoll(d.poll, String(d.topic), where),
    timeoutMs: Math.max(0, num(d.timeoutSec !== undefined ? d.timeoutSec : defaults.timeoutSec, 0)) * 1000,
    notifyOffline: (d.notifyOffline !== undefined ? d.notifyOffline : defaults.notifyOffline) !== false,
    connectItem: d.connectItem && NAME_RE.test(d.connectItem) ? d.connectItem : null,
    points: [],
  };
  if (dev.connectItem && !dev.room) {
    warnings.push(`${where}: connectItem без room — не используется`);
    dev.connectItem = null;
  }

  (Array.isArray(d.points) ? d.points : []).forEach((p, j) => {
    const pw = `${where}, точка ${p && p.item_name ? p.item_name : `#${j + 1}`}`;
    if (!p || typeof p !== 'object') {
      warnings.push(`${pw}: не объект — пропущено`);
      return;
    }
    const request = p.request || 'sensors';
    const room = p.room || dev.room;
    const type = p.type || 'num';
    if (!REQUESTS.includes(request)) return warnings.push(`${pw}: request должен быть ${REQUESTS.join(', ')} — пропущено`);
    if (!room || !NAME_RE.test(room)) return warnings.push(`${pw}: нет room — пропущено`);
    if (!p.item_name || !NAME_RE.test(p.item_name)) return warnings.push(`${pw}: нет item_name — пропущено`);
    if (!TYPES.includes(type)) return warnings.push(`${pw}: type должен быть ${TYPES.join(', ')} — пропущено`);
    if (request === 'setpoints' && !/^s/.test(p.item_name)) {
      warnings.push(`${pw}: имя уставки начинается с «s» (sTemp01) — иначе приложение не найдёт её`);
    }
    const key = itemKey(request, room, p.item_name);
    if (points[key]) return warnings.push(`${pw}: повтор ${key} — пропущено`);

    const topic = String(p.topic || dev.topic);
    const scale = num(p.scale, 1) || 1;
    const point = {
      key,
      device: dev.id,
      request,
      room,
      item_name: p.item_name,
      type,
      itemType: ITEM_TYPES[type],
      topic,
      path: p.path === undefined ? null : p.path,
      map: p.map && typeof p.map === 'object' ? p.map : null,
      scale,
      offset: num(p.offset, 0),
      decimals: p.decimals === undefined ? null : Math.max(0, Math.min(6, Math.trunc(num(p.decimals, 0)))),
      deadband: Math.max(0, num(p.deadband !== undefined ? p.deadband : defaults.deadband, 0)),
      republishMs: Math.max(0, num(p.republishSec !== undefined ? p.republishSec : defaults.republishSec, 300)) * 1000,
      min: num(p.min, null),
      max: num(p.max, null),
      set: normSet(p.set, topic, pw),
    };
    points[key] = point;
    dev.points.push(key);
    addTopic(topic, key);
  });

  if (!dev.points.length) warnings.push(`${where}: нет точек`);
  devices[dev.id] = dev;
});

const topics = [...Object.keys(byTopic), ...wildcards.map((w) => w.topic)];
const nr = { dID: cfg.dID, rooms, devices, points, byTopic, wildcards, topics, loadedAt: Date.now() };
global.set('nr', nr);

warnings.forEach((w) => node.warn(w));
const summary = {
  dID: nr.dID,
  devices: Object.keys(devices).length,
  points: Object.keys(points).length,
  topics,
  warnings,
};
node.status({
  fill: warnings.length ? 'yellow' : 'green',
  shape: 'dot',
  text: `${nr.dID}: устройств ${summary.devices}, точек ${summary.points}${warnings.length ? `, замечаний ${warnings.length}` : ''}`,
});
return { topic: 'config', payload: summary };
