// Поиск новых устройств: сбор (вкладка «5. Поиск устройств»).
// Вход — от «Предобработка MQTT»: { topic, payload, retain } топиков, которых нет в devices.json.
//   • <base>/bridge/devices (zigbee2mqtt, retained) — список Zigbee-устройств с моделями и полями (exposes);
//   • остальные топики — образец полей последнего сообщения (путь, тип, значение) и число сообщений.
// Служебные топики (команды /set и /get, bridge, availability, discovery, $SYS) не собираются.
// Результат хранится в flow «scan»; отправляет его «Поиск: управление».

const MAX_TOPICS = 300;
const MAX_FIELDS = 30;
const MAX_DEPTH = 3;
const MAX_ZIGBEE = 300;
const MAX_FEATURES = 40;
const SKIP = [
  /^\$SYS\//, /\/(set|get)(\/.*)?$/, /^[^/]+\/bridge\//, /\/availability$/, /\/LWT$/,
  /^homeassistant\//, /^tasmota\/discovery\//, /^shellies\/announce$/,
];

const scan = flow.get('scan');
if (!scan || scan.state !== 'running' || !msg.topic) return null;
scan.messages++;
const topic = String(msg.topic);
const payload = msg.payload;

// Значение для показа в приложении: коротко
function sample(v) {
  if (typeof v === 'string') return v.length > 40 ? `${v.slice(0, 40)}…` : v;
  return v;
}
function kindOf(v) {
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (v === null) return 'null';
  return 'string';
}

// Поля сообщения: { path: 'ENERGY.Power', kind, value }
function fieldsOf(obj) {
  const out = [];
  (function walk(o, prefix, depth) {
    for (const [k, v] of Object.entries(o)) {
      if (out.length >= MAX_FIELDS) return;
      const path = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (depth < MAX_DEPTH) walk(v, path, depth + 1);
      } else if (!Array.isArray(v)) {
        out.push({ path, kind: kindOf(v), value: sample(v) });
      }
    }
  })(obj, '', 1);
  return out;
}

// exposes zigbee2mqtt: составные (light, switch, climate…) раскрываются в features
function featuresOf(exposes) {
  const out = [];
  (function walk(list, group, endpoint) {
    for (const e of Array.isArray(list) ? list : []) {
      if (out.length >= MAX_FEATURES || !e || typeof e !== 'object') return;
      if (Array.isArray(e.features) && !e.property) {
        walk(e.features, e.type || group, e.endpoint || endpoint);
        continue;
      }
      if (!e.property) continue;
      const f = { property: e.property, type: e.type, access: Number(e.access) || 0 };
      if (group) f.group = group;
      if (e.endpoint || endpoint) f.endpoint = e.endpoint || endpoint;
      for (const k of ['unit', 'value_min', 'value_max', 'value_step', 'value_on', 'value_off', 'label', 'description']) {
        if (e[k] !== undefined) f[k] = typeof e[k] === 'string' ? e[k].slice(0, 120) : e[k];
      }
      if (Array.isArray(e.values)) f.values = e.values.slice(0, 20).map(String);
      out.push(f);
    }
  })(exposes, null, null);
  return out;
}

const bridge = /^(.+)\/bridge\/devices$/.exec(topic);
if (bridge) {
  if (!Array.isArray(payload)) return null;
  scan.zigbee = {
    base: bridge[1],
    devices: payload
      .filter((d) => d && typeof d === 'object' && d.type !== 'Coordinator' && d.friendly_name)
      .slice(0, MAX_ZIGBEE)
      .map((d) => {
        const def = d.definition && typeof d.definition === 'object' ? d.definition : null;
        return {
          ieee: d.ieee_address || null,
          name: String(d.friendly_name),
          type: d.type || null,
          model: (def && def.model) || d.model_id || null,
          vendor: (def && def.vendor) || d.manufacturer || null,
          description: (def && def.description) || null,
          supported: d.supported !== false && Boolean(def),
          interviewed: d.interview_completed !== false,
          disabled: d.disabled === true,
          exposes: featuresOf(def && def.exposes),
        };
      }),
  };
  scan.dirty = true;
  return null;
}

if (SKIP.some((re) => re.test(topic))) return null;
let entry = scan.topics[topic];
if (!entry) {
  if (Object.keys(scan.topics).length >= MAX_TOPICS) {
    scan.dropped++;
    return null;
  }
  entry = scan.topics[topic] = { topic, count: 0, firstSeen: new Date().toISOString() };
}
entry.count++;
entry.lastSeen = new Date().toISOString();
entry.retain = msg.retain === true;
if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
  entry.fields = fieldsOf(payload);
  delete entry.value;
  delete entry.kind;
} else {
  entry.kind = Array.isArray(payload) ? 'array' : kindOf(payload);
  entry.value = Array.isArray(payload) ? `[${payload.length}]` : sample(payload);
  delete entry.fields;
}
scan.dirty = true;
return null;
