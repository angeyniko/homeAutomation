// ── Разбор devices.json: общий для «Разбор конфигурации» и «Правка устройств» ──
// parseDevices(cfg) → { rooms, devices, points, byTopic, wildcards, topics, safeAfterMs, warnings }
// ИК-передатчик (устройство с ir): точки с ir отправляют выученные коды (файл ir_codes.json, README 3.3);
// топик состояния передатчика подписан ключом «ir|<id устройства>» — по нему приходит выученный код.
// buildManifest(cfg, parsed, source) → описание устройств для сервера (init/devices)
// Нужен _common (itemKey) — включается после него.

const DID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NAME_RE = /^[^\s|]{1,64}$/;
const REQUESTS = ['sensors', 'setpoints', 'system'];
const TYPES = ['num', 'bool', 'str'];
const ITEM_TYPES = { num: 'num', bool: 'bool', str: 'str' };
const IR_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
// Поля MQTT ИК-передатчика по умолчанию — Moes UFO-R11 (zigbee2mqtt)
const IR_DEFAULTS = { send: 'ir_code_to_send', learn: 'learn_ir_code', learned: 'learned_ir_code', learnTimeoutSec: 60 };
const SAFE_AFTER_SEC = 300;

// Имена ИК-кодов точки: значения карты или шаблон «temp{value}» для целых min…max
function irCodeNames(ir, min, max) {
  if (ir.map) return [...new Set(Object.values(ir.map))];
  if (ir.template && min !== null && max !== null && max - min <= 100) {
    const out = [];
    for (let v = Math.ceil(min); v <= max; v++) out.push(ir.template.replace('{value}', String(v)));
    return out;
  }
  return ir.template ? [ir.template] : [];
}


function parseDevices(cfg) {
  const warnings = [];
  const num = (v, d) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

  // Неизвестные поля — почти всегда опечатка (deadbnad, item-name): иначе они молча не действуют.
  // Поля, начинающиеся с «_» или comment, — пояснения, их не проверяем.
  const KNOWN = {
    top: ['dID', 'defaults', 'rooms', 'devices'],
    defaults: ['republishSec', 'timeoutSec', 'notifyOffline', 'deadband', 'safeAfterSec'],
    device: ['id', 'title', 'topic', 'room', 'poll', 'timeoutSec', 'notifyOffline', 'connectItem', 'ir', 'points'],
    point: ['item_name', 'request', 'room', 'type', 'topic', 'path', 'map', 'scale', 'offset', 'decimals',
      'deadband', 'republishSec', 'min', 'max', 'set', 'ir', 'safe'],
    ir: ['topic', 'send', 'learn', 'learned', 'learnTimeoutSec'],
    set: ['topic', 'field', 'map', 'qos', 'retain', 'echo'],
    poll: ['topic', 'payload', 'intervalSec'],
  };
  function checkFields(obj, kind, where) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    const bad = Object.keys(obj).filter((k) => !KNOWN[kind].includes(k) && !/^(_|comment)/.test(k));
    if (bad.length) warnings.push(`${where}: неизвестное поле ${bad.join(', ')} — не используется (опечатка?)`);
  }
  checkFields(cfg, 'top', 'devices.json');
  checkFields(cfg.defaults, 'defaults', 'defaults');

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

  // ИК-передатчик: ir: true (поля UFO-R11) или { topic, send, learn, learned, learnTimeoutSec }
  function normDeviceIr(ir, topic, where) {
    if (!ir) return null;
    const o = ir === true ? {} : ir;
    if (typeof o !== 'object' || Array.isArray(o)) {
      warnings.push(`${where}: ir — true или объект — ИК отключён`);
      return null;
    }
    checkFields(o, 'ir', `${where}, ir`);
    const t = o.topic || `${topic}/set`;
    if (/[+#]/.test(t) || /[+#]/.test(topic)) {
      warnings.push(`${where}: у ИК-передатчика нельзя + и # в топиках — ИК отключён`);
      return null;
    }
    const field = (k) => (typeof o[k] === 'string' && o[k] ? o[k] : IR_DEFAULTS[k]);
    return {
      topic: t, send: field('send'), learn: field('learn'), learned: field('learned'),
      learnTimeoutMs: Math.max(10, Math.min(300, num(o.learnTimeoutSec, IR_DEFAULTS.learnTimeoutSec))) * 1000,
    };
  }

  // ИК точки: { "<значение>": "<имя кода>" } или шаблон «temp{value}» (число)
  function normPointIr(ir, type, where) {
    if (typeof ir === 'string') {
      if (type !== 'num' || !ir.includes('{value}') || !IR_CODE_RE.test(ir.replace('{value}', '0'))) {
        warnings.push(`${where}: ir-шаблон — для числа, с {value} (temp{value}) — ИК отключён`);
        return null;
      }
      return { map: null, template: ir };
    }
    if (!ir || typeof ir !== 'object' || Array.isArray(ir) || !Object.keys(ir).length) {
      warnings.push(`${where}: ir — карта «значение → имя кода» или шаблон temp{value} — ИК отключён`);
      return null;
    }
    const bad = Object.values(ir).filter((n) => typeof n !== 'string' || !IR_CODE_RE.test(n));
    if (bad.length) {
      warnings.push(`${where}: имя ИК-кода — латиница, цифры, _ . - (до 64): ${bad.map(String).join(', ')} — ИК отключён`);
      return null;
    }
    return { map: ir, template: null };
  }

  // Безопасное значение точки (при потере связи с сервером): по типу точки
  function normSafe(v, point, where) {
    if (v === undefined) return undefined;
    if (point.type === 'bool') {
      const b = toBool(v);
      if (b !== null) return b;
    } else if (point.type === 'num') {
      const n = Number(v);
      if (v !== '' && v !== null && typeof v !== 'boolean' && Number.isFinite(n)
        && (point.min === null || n >= point.min) && (point.max === null || n <= point.max)) return n;
    } else if (typeof v === 'string' || typeof v === 'number') {
      return String(v);
    }
    warnings.push(`${where}: safe ${JSON.stringify(v)} не подходит точке (${point.type}${point.min !== null || point.max !== null ? `, ${point.min ?? '…'}..${point.max ?? '…'}` : ''}) — не используется`);
    return undefined;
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
    checkFields(d, 'device', where);
    if (d.poll && typeof d.poll === 'object') checkFields(d.poll, 'poll', `${where}, poll`);
    const dev = {
      id: String(d.id),
      title: d.title || String(d.id),
      topic: String(d.topic),
      room: d.room,
      poll: normPoll(d.poll, String(d.topic), where),
      timeoutMs: Math.max(0, num(d.timeoutSec !== undefined ? d.timeoutSec : defaults.timeoutSec, 0)) * 1000,
      notifyOffline: (d.notifyOffline !== undefined ? d.notifyOffline : defaults.notifyOffline) !== false,
      connectItem: d.connectItem && NAME_RE.test(d.connectItem) ? d.connectItem : null,
      ir: normDeviceIr(d.ir, String(d.topic), where),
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
      checkFields(p, 'point', pw);
      if (p.set && typeof p.set === 'object') checkFields(p.set, 'set', `${pw}, set`);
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
      if (!rooms[room] && room !== 'common') {
        warnings.push(`${pw}: комнаты ${room} нет в rooms — на сервере она появится как «Комната-${room}»`);
      }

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
        ir: null,
        safe: undefined,
      };
      if (p.ir !== undefined) {
        if (!dev.ir) {
          warnings.push(`${pw}: ir у точки, но устройство не ИК-передатчик (нет ir у устройства) — не используется`);
        } else {
          point.ir = normPointIr(p.ir, type, pw);
          if (point.ir) {
            if (p.set) warnings.push(`${pw}: у ИК-точки set не нужен — команда отправляет ИК-код`);
            // ИК не сообщает состояние: значение точки — последняя команда (echo)
            point.set = { topic: dev.ir.topic, field: dev.ir.send, map: null, qos: 1, retain: false, echo: true };
          }
        }
      }
      point.safe = normSafe(p.safe, point, pw);
      if (point.safe !== undefined && !point.set) {
        warnings.push(`${pw}: safe только для управляемой точки (set или ir) — не используется`);
        point.safe = undefined;
      }
      points[key] = point;
      dev.points.push(key);
      if (!point.ir) addTopic(topic, key); // ИК-точки не читаются из MQTT
    });

    // Состояние передатчика: выученный код (learned_ir_code)
    if (dev.ir) addTopic(dev.topic, `ir|${dev.id}`);
    if (!dev.points.length) warnings.push(`${where}: нет точек`);
    devices[dev.id] = dev;
  });

  const topics = [...Object.keys(byTopic), ...wildcards.map((w) => w.topic)];
  const safeAfterMs = Math.max(0, num(defaults.safeAfterSec, SAFE_AFTER_SEC)) * 1000;
  return { rooms, devices, points, byTopic, wildcards, topics, safeAfterMs, warnings };
}

// Описание устройств для сервера: комнаты, точки (без топиков записи и map) и исходный текст
// конфигурации (config) — по нему приложение редактирует устройства. version — хеш всего описания:
// правка из приложения принимается, только если основана на текущей версии.
function buildManifest(cfg, parsed, source) {
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  const manifestRooms = {};
  for (const [key, r] of Object.entries(parsed.rooms)) {
    if (!NAME_RE.test(key) || !r || typeof r !== 'object') continue;
    manifestRooms[key] = { title: str(r.title, 100) || '', group: str(r.group, 100) || '' };
  }
  const body = {
    rooms: manifestRooms,
    devices: Object.values(parsed.devices).map((d) => ({
      id: d.id,
      title: d.title,
      topic: d.topic,
      room: d.room || null,
      timeoutSec: d.timeoutMs / 1000,
      connectItem: d.connectItem,
      ir: Boolean(d.ir),
      points: d.points.map((k) => {
        const p = parsed.points[k];
        const out = { request: p.request, room: p.room, item_name: p.item_name, type: p.type, writable: !!p.set, min: p.min, max: p.max };
        if (p.ir) out.ir = irCodeNames(p.ir, p.min, p.max);
        if (p.safe !== undefined) out.safe = p.safe;
        return out;
      }),
    })),
    warnings: parsed.warnings.slice(0, 200),
    source,
    config: cfg,
  };
  return { ...body, version: hash32(JSON.stringify(body)) };
}
