// utils/deviceSuggest.js
// Поиск новых устройств → черновик описания для devices.json (редактор устройства).
//   suggestions(scan, { manifest, pointOwners, room, existingIds }) → { zigbee: [...], topics: [...], configuredZigbee }
// Каждое предложение: { key, source, name, subtitle, topic, warnings, skipped, device }.
//   device — описание устройства в формате devices.json, имена параметров — по правилам nodeRed/SETUP.md
//   (шаг 4): префикс + тип + номер, номер — первый свободный в комнате; управляемый параметр —
//   пара «датчик aXxxNN + уставка sXxxNN с set». Черновик проверяет и правит человек в редакторе.

// Свойство устройства (поле сообщения, без регистра) → параметр
//   prefix — префикс имени (SETUP.md); type — num | bool | str; skipUnits — единицы, при которых не брать
const PROPS = {
  temperature: { prefix: 'dTemp', decimals: 1, deadband: 0.2 },
  local_temperature: { prefix: 'dTemp', decimals: 1, deadband: 0.2 },
  device_temperature: null,
  humidity: { prefix: 'dHum', decimals: 0, deadband: 1 },
  pressure: { prefix: 'dPress', decimals: 0, deadband: 1 },
  power: { prefix: 'dPower', decimals: 0, deadband: 2 },
  energy: { prefix: 'dEnergy', decimals: 2, deadband: 0.01 },
  total: { prefix: 'dEnergy', decimals: 2, deadband: 0.01 },
  voltage: { prefix: 'dVoltage', decimals: 0, deadband: 1, skipUnits: ['mV'] },
  current: { prefix: 'dСurrent', decimals: 2, deadband: 0.05 }, // «С» кириллическая — как на сервере
  frequency: { prefix: 'dFrequency', decimals: 1, deadband: 0.1 },
  battery: { prefix: 'dBat', decimals: 0, deadband: 1, republishSec: 3600 },
  occupancy: { prefix: 'dMove', type: 'bool' },
  presence: { prefix: 'dMove', type: 'bool' },
  motion: { prefix: 'dMove', type: 'bool' },
  water_leak: { prefix: 'dLeak', type: 'bool' },
  leak: { prefix: 'dLeak', type: 'bool' },
  smoke: { prefix: 'dFire', type: 'bool' },
  fire: { prefix: 'dFire', type: 'bool' },
  contact: { prefix: 'dContact', type: 'bool' },
  illuminance: { prefix: 'dLux', decimals: 0, deadband: 5 },
  illuminance_lux: { prefix: 'dLux', decimals: 0, deadband: 5 },
  co2: { prefix: 'dCO2', decimals: 0, deadband: 10 },
  system_mode: { prefix: 'dMode', type: 'str' },
  running_state: { prefix: 'dStatus', type: 'str' },
};
// Уставки (записываемые числа) → пара к датчику с тем же номером
const SETPOINTS = {
  current_heating_setpoint: { prefix: 'sTemp', pair: 'dTemp', decimals: 1 },
  occupied_heating_setpoint: { prefix: 'sTemp', pair: 'dTemp', decimals: 1 },
};
// Записываемое ON/OFF → пара aXxx (датчик) + sXxx (уставка с set); по группе zigbee2mqtt
const SWITCH_BY_GROUP = { light: 'Lamp', fan: 'Fan', switch: 'Relay', valve: 'Valve', lock: 'Relay' };

const leaf = (path) => String(path).split('.').pop().toLowerCase();
const isOnOff = (v) => typeof v === 'string' && /^(on|off)$/i.test(v);

// Номера: первый свободный в комнате с учётом уже занятых и уже предложенных
function namer(used, room) {
  const taken = (request, name) => used.has(`${request}|${room}|${name}`);
  const take = (request, name) => used.add(`${request}|${room}|${name}`);
  const nn = (n) => String(n).padStart(2, '0');
  return {
    one(prefix, request = 'sensors') {
      let n = 1;
      while (taken(request, `${prefix}${nn(n)}`)) n++;
      take(request, `${prefix}${nn(n)}`);
      return `${prefix}${nn(n)}`;
    },
    // датчик + уставка с одним номером (aLamp01 ↔ sLamp01)
    pair(word) {
      let n = 1;
      while (taken('sensors', `a${word}${nn(n)}`) || taken('setpoints', `s${word}${nn(n)}`)) n++;
      take('sensors', `a${word}${nn(n)}`);
      take('setpoints', `s${word}${nn(n)}`);
      return [`a${word}${nn(n)}`, `s${word}${nn(n)}`];
    },
    // уставка с номером своего датчика (dTemp02 → sTemp02), если он свободен
    setpointFor(prefix, sensorName) {
      const num = sensorName ? sensorName.replace(/^\D+/, '') : '';
      if (num && !taken('setpoints', `${prefix}${num}`)) {
        take('setpoints', `${prefix}${num}`);
        return `${prefix}${num}`;
      }
      return this.one(prefix, 'setpoints');
    },
  };
}

function numericPoint(def, path, name, extra = {}) {
  const p = { path, item_name: name };
  if (def.type && def.type !== 'num') p.type = def.type;
  if (def.decimals !== undefined && def.type !== 'bool' && def.type !== 'str') p.decimals = def.decimals;
  if (def.deadband) p.deadband = def.deadband;
  if (def.republishSec) p.republishSec = def.republishSec;
  return { ...p, ...extra };
}

// Пара ON/OFF: датчик и уставка, map — если устройство присылает не true/false
function switchPair(names, path, onOff, setExtra = {}) {
  const map = onOff ? { [onOff[0]]: true, [onOff[1]]: false } : null;
  const sensor = { path, item_name: names[0], type: 'bool' };
  const setpoint = { path, request: 'setpoints', item_name: names[1], type: 'bool' };
  if (map) {
    sensor.map = map;
    setpoint.map = { ...map };
  }
  setpoint.set = { ...setExtra };
  return [sensor, setpoint];
}

function uniqueId(base, ids) {
  let id = String(base || 'device').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'device';
  if (!ids.has(id)) {
    ids.add(id);
    return id;
  }
  let n = 2;
  while (ids.has(`${id}_${n}`)) n++;
  ids.add(`${id}_${n}`);
  return `${id}_${n}`;
}

// Zigbee2MQTT: точки по exposes
function fromZigbee(dev, base, ctx) {
  const names = namer(ctx.used, ctx.room);
  const points = [];
  const skipped = [];
  const warnings = [];
  if (!dev.supported) warnings.push('zigbee2mqtt не знает это устройство — поля не описаны, проверьте вручную');
  if (!dev.interviewed) warnings.push('сопряжение не закончено (interview) — устройство может присылать не всё');
  if (dev.disabled) warnings.push('устройство отключено в zigbee2mqtt');
  const features = Array.isArray(dev.exposes) ? dev.exposes : [];
  const readable = (f) => (f.access & 1) === 1;
  const writable = (f) => (f.access & 2) === 2;
  const usedProps = new Set();

  for (const f of features) {
    const prop = f.property;
    if (!prop || usedProps.has(prop)) continue;
    const key = prop.toLowerCase();
    if (f.type === 'binary' && writable(f) && (key === 'state' || /^state_/.test(key))) {
      const word = SWITCH_BY_GROUP[f.group] || 'Relay';
      const onOff = f.value_on === true ? null : [String(f.value_on ?? 'ON'), String(f.value_off ?? 'OFF')];
      points.push(...switchPair(names.pair(word), prop, onOff, { field: prop }));
      usedProps.add(prop);
      continue;
    }
    if (SETPOINTS[key] && writable(f)) continue; // после датчиков — чтобы взять номер пары
    const def = PROPS[key];
    if (!def || !readable(f) || (def.skipUnits && def.skipUnits.includes(f.unit))) {
      skipped.push(prop);
      continue;
    }
    const extra = {};
    if (def.type === 'bool' && f.value_on !== undefined && f.value_on !== true) {
      extra.map = { [String(f.value_on)]: true, [String(f.value_off)]: false };
    }
    points.push(numericPoint(def, prop, names.one(def.prefix), extra));
    usedProps.add(prop);
  }
  for (const f of features) {
    const sp = SETPOINTS[(f.property || '').toLowerCase()];
    if (!sp || !writable(f) || usedProps.has(f.property)) continue;
    const sensor = points.find((p) => p.item_name.startsWith(sp.pair) && !p.request);
    const p = { path: f.property, request: 'setpoints', item_name: names.setpointFor(sp.prefix, sensor && sensor.item_name), decimals: sp.decimals };
    if (Number.isFinite(f.value_min)) p.min = f.value_min;
    if (Number.isFinite(f.value_max)) p.max = f.value_max;
    p.set = { field: f.property };
    points.push(p);
    usedProps.add(f.property);
  }
  const topic = `${base}/${dev.name}`;
  return {
    key: `zigbee:${dev.ieee || dev.name}`,
    source: 'zigbee',
    name: dev.name,
    subtitle: [dev.vendor, dev.model, dev.description].filter(Boolean).join(' · '),
    topic,
    warnings,
    skipped: skipped.filter((s) => s !== 'linkquality'),
    device: { id: uniqueId(dev.name, ctx.ids), title: dev.name, topic, ...(ctx.room ? { room: ctx.room } : {}), points },
  };
}

// Произвольный топик: точки по полям образца или по самому значению
function fromTopic(entry, ctx) {
  const names = namer(ctx.used, ctx.room);
  const points = [];
  const skipped = [];
  const warnings = [];
  const topic = entry.topic;
  const parts = topic.split('/');
  const tasmota = /^(stat|tele)$/.test(parts[0]) && parts.length === 3 ? parts[1] : null;

  if (Array.isArray(entry.fields)) {
    const usedNames = new Set();
    for (const f of entry.fields) {
      const def = PROPS[leaf(f.path)];
      if (!def || usedNames.has(f.path) || f.kind === 'null') {
        skipped.push(f.path);
        continue;
      }
      if (leaf(f.path) === 'power' && isOnOff(f.value)) { // Tasmota tele/STATE: POWER: "ON"
        skipped.push(f.path);
        continue;
      }
      const extra = {};
      if (def.type === 'bool' && isOnOff(f.value)) extra.map = { ON: true, OFF: false };
      points.push(numericPoint(def, f.path, names.one(def.prefix), extra));
      usedNames.add(f.path);
    }
  } else if (isOnOff(entry.value)) {
    // Реле: stat/<имя>/POWER → команда в cmnd/<имя>/POWER (Tasmota); иначе <топик>/set
    const setTopic = tasmota && parts[0] === 'stat' ? `cmnd/${parts[1]}/${parts[2]}` : null;
    const [a, s] = switchPair(names.pair('Relay'), undefined, ['ON', 'OFF'], setTopic ? { topic: setTopic } : {});
    delete a.path;
    delete s.path;
    points.push(a, s);
  } else {
    const def = PROPS[leaf(parts[parts.length - 1])];
    const p = def ? numericPoint(def, undefined, names.one(def.prefix)) : { item_name: '' };
    delete p.path;
    if (!def && entry.kind === 'boolean') p.type = 'bool';
    if (!def && entry.kind === 'string') p.type = 'str';
    if (!def) warnings.push('имя параметра подобрать не удалось — укажите item_name в редакторе');
    points.push(p);
  }
  if (!points.length) warnings.push('знакомых полей нет — опишите точки в редакторе');
  const idBase = tasmota || parts.filter((x) => !/^(tele|stat|SENSOR|STATE|state|status)$/.test(x)).pop() || topic;
  return {
    key: `topic:${topic}`,
    source: 'mqtt',
    name: topic,
    subtitle: `сообщений ${entry.count || 0}${entry.retain ? ', retained' : ''}`,
    topic,
    sample: entry.fields || (entry.value !== undefined ? [{ path: '', kind: entry.kind, value: entry.value }] : []),
    warnings,
    skipped,
    device: { id: uniqueId(idBase, ctx.ids), title: idBase, topic, ...(ctx.room ? { room: ctx.room } : {}), points },
  };
}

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

export function suggestions(scan, { manifest = null, pointOwners = {}, room = '', existingIds = [] } = {}) {
  const used = new Set(Object.keys(pointOwners));
  const ids = new Set(existingIds.map(String));
  const ctx = { used, ids, room };
  const known = (manifest?.devices || []).map((d) => d.topic).filter(Boolean);
  const isKnown = (t) => known.some((k) => k === t || topicMatches(k, t));
  const out = { zigbee: [], topics: [], configuredZigbee: [] };
  if (!scan) return out;

  const zb = scan.zigbee;
  const zbTopics = new Set();
  if (zb && Array.isArray(zb.devices)) {
    for (const dev of zb.devices) {
      if (!dev || typeof dev.name !== 'string' || !dev.name) continue;
      const topic = `${zb.base}/${dev.name}`;
      zbTopics.add(topic);
      if (isKnown(topic)) out.configuredZigbee.push(dev.name);
      else out.zigbee.push(fromZigbee(dev, zb.base, ctx));
    }
  }
  for (const entry of Array.isArray(scan.topics) ? scan.topics : []) {
    if (!entry || !entry.topic || zbTopics.has(entry.topic) || isKnown(entry.topic)) continue;
    out.topics.push(fromTopic(entry, ctx));
  }
  return out;
}
