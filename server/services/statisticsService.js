// services/statisticsService.js
// Статистика объектов (STATISTICS_ENABLED=true; по умолчанию выключена): значения параметров,
// работа регуляторов и события — в SQLite (statisticsStore.js), графики — приложению и Telegram.
// Статистика только наблюдает: на управление она не влияет, Node-RED в ней не участвует.
// Подробно — docs/statistics.md.
//
//   значения устройств   messageStore.onDeviceMessage ─▶ onDevicePost ─┐
//   команды              commandGateway.onExecuted    ─▶ onCommand    ─┤  правила <dID>_statistics.json
//   регуляторы           automationService.snapshot (раз в минуту)    ─┤  (statisticsConfig.js)
//   журнал автоматики    eventBus 'automation'                         ─┤        │
//   уведомления          eventBus 'notification'                       ─┤        ▼
//   режимы               eventBus 'modes'                              ─┤  буфер в памяти ─▶ раз в
//   связь Node-RED       onConnection                                  ─┘  STATISTICS_FLUSH_SEC — одной
//                                                                          транзакцией в <dID>.sqlite
// Раз в сутки — удаление по срокам хранения и ограничение размера STATISTICS_MAX_MB.
'use strict';

const path = require('path');
const logger = require('./logger.js');
const SCN = require('./scenarioEngine.js');
const { buildCatalog, initialValues, normalizeValue, pointKey, REQUESTS } = require('./scenarioCatalog.js');
const SC = require('./statisticsConfig.js');
const OV = require('./objectView.js');

const TICK_MS = 15 * 1000;
const REGULATOR_SAMPLE_MS = 60 * 1000;
const CATALOG_REFRESH_MS = 5 * 60 * 1000;
const MAINTENANCE_CHECK_MS = 60 * 60 * 1000;
const MAINTENANCE_EVERY_MS = 24 * 60 * 60 * 1000;
const MAX_BUFFER = 200000; // значений одного объекта, если запись на диск не удаётся
const DAY = 86400;
const PERIOD_SEC = { day: DAY, week: 7 * DAY, month: 31 * DAY, year: 366 * DAY };
const DEMAND_VALUE = { heat: 1, cool: -1, idle: 0 };
// Записи журнала автоматики, которые событиями не нужны: служебные и повтор других источников
const SKIP_JOURNAL = new Set(['пропуск', 'тест', 'загружено', 'регуляторы', 'точки объекта', 'режимы', 'ручное управление']);

const clampInt = (v, d, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : d;
};

function settingsFromEnv(env = process.env) {
  const { dataDir } = require('./envLoader.js');
  return {
    enabled: String(env.STATISTICS_ENABLED || '').trim().toLowerCase() === 'true',
    dir: env.STATISTICS_DIR && String(env.STATISTICS_DIR).trim()
      ? String(env.STATISTICS_DIR).trim() : path.join(dataDir(env), 'statistics'),
    flushSec: clampInt(env.STATISTICS_FLUSH_SEC, 180, 15, 3600),
    retention: {
      rawDays: clampInt(env.STATISTICS_RAW_DAYS, 30, 1, 3650),
      m5Days: clampInt(env.STATISTICS_5M_DAYS, 365, 1, 3650),
      h1Days: clampInt(env.STATISTICS_1H_DAYS, 1825, 1, 36500),
      eventsDays: clampInt(env.STATISTICS_EVENTS_DAYS, 365, 1, 36500),
    },
    maxMB: clampInt(env.STATISTICS_MAX_MB, 500, 0, 1000000),
  };
}

// Значение для графика: число; ON/OFF и true/false — 1/0; остальные строки не пишутся
function toNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === 'ON' || v === 'true') return 1;
  if (v === 'OFF' || v === 'false') return 0;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function aggregate(win, agg) {
  if (!win || !win.n) return null;
  switch (agg) {
    case 'min': return win.min;
    case 'max': return win.max;
    case 'last': return win.last;
    default: return win.sum / win.n;
  }
}

function createStatisticsService({
  settings,
  store,
  readStatConfig,                        // async dID → содержимое <dID>_statistics.json | null
  writeStatConfig,                       // async (dID, config) → void
  readConfig = async () => null,         // async dID → config-файл объекта
  readManifest = async () => null,       // async dID → описание устройств
  automationSnapshot = () => null,       // dID → automationService.snapshot(dID)
  broadcast = () => 0,                   // (dID, payload) → разослать конфигурацию Vue объекта
  now = Date.now,
  log = logger,
}) {
  const objects = new Map(); // dID → объект статистики
  const pending = new Map();
  const buffers = new Map(); // dID → { samples: Map('key\tts' → [key, ts, v]), events: [], meta: {} }
  const timers = [];
  let lastMaintenance = 0;
  let running = false;

  const sec = (ms = now()) => Math.floor(ms / 1000);

  // ── Объект ────────────────────────────────────────────────────────────
  async function create(dID) {
    const raw = await readStatConfig(dID);
    const { config, notes, migrated } = SC.normalize(raw);
    if (migrated) log.logInfoMessage(`[statistics] - ${dID}: настройки «Аналитики» переведены в новый формат${notes.length ? ` (${notes.join('; ')})` : ''}`);
    else if (notes.length) log.logErrorMessage(`[statistics] - ${dID}: ${notes.join('; ')}`);
    const obj = {
      dID, config, notes, migrated, values: {}, mem: {}, startedAt: now(), rules: new Map(),
      catalog: { points: {} }, objectConfig: null, catalogAt: 0, regAt: 0, metaSent: new Set(),
    };
    await refreshCatalog(obj);
    Object.assign(obj.values, initialValues(obj.objectConfig, { now: now() }));
    compileRules(obj);
    objects.set(dID, obj);
    return obj;
  }

  function ensure(dID) {
    if (objects.has(dID)) return Promise.resolve(objects.get(dID));
    if (!pending.has(dID)) {
      const p = create(dID).finally(() => pending.delete(dID));
      pending.set(dID, p);
    }
    return pending.get(dID);
  }

  async function refreshCatalog(obj) {
    obj.catalogAt = now();
    const [config, manifest] = await Promise.all([
      Promise.resolve(readConfig(obj.dID)).catch(() => null),
      Promise.resolve(readManifest(obj.dID)).catch(() => null),
    ]);
    obj.objectConfig = config || {};
    obj.catalog = buildCatalog(obj.objectConfig, manifest);
  }

  function compileRules(obj) {
    const prev = obj.rules;
    obj.rules = new Map();
    for (const [id, rule] of Object.entries(obj.config.params)) {
      let cond = null;
      if (rule.condition) {
        const c = SCN.compileCondition(rule.condition, obj.catalog);
        if (c.ok) cond = c.node;
        else log.logErrorMessage(`[statistics] - ${obj.dID}/${id}: условие не разобрано — ${c.errors.join('; ')}`);
      }
      const old = prev.get(id);
      const same = old && JSON.stringify(old.rule) === JSON.stringify(rule);
      obj.rules.set(id, { id, rule, cond, condBroken: Boolean(rule.condition && !cond), st: same ? old.st : {} });
    }
  }

  function seriesMeta(obj, key) {
    if (key.startsWith('reg|')) {
      const [, id, what] = key.split('|');
      const reg = (automationSnapshot(obj.dID)?.regulators || []).find((r) => r.id === id);
      const name = reg?.title || id;
      const titles = { measured: 'измерено', setpoint: 'уставка', demand: 'работа' };
      const unit = what === 'demand' ? null : (reg?.kind === 'humidity' ? '%' : '°C');
      return { kind: 'regulator', title: `${name}: ${titles[what] || what}`, unit };
    }
    const [room, item] = key.split('|');
    const r = obj.objectConfig?.[room] || {};
    const section = ['sensors', 'system', 'setpoints'].find((s) => r[s] && r[s][item]) || 'sensors';
    const rule = obj.config.params[key];
    const roomTitle = room === OV.COMMON_KEY ? OV.COMMON_TITLE : (r.group || r.title || room);
    return {
      kind: 'param',
      title: `${roomTitle}: ${rule?.title || OV.paramTitle(item, r._meta?.[`${section}|${item}`])}`,
      unit: OV.paramUnit(item) || null,
    };
  }

  // ── Буфер ─────────────────────────────────────────────────────────────
  function buffer(dID) {
    if (!buffers.has(dID)) buffers.set(dID, { samples: new Map(), events: [], meta: {} });
    return buffers.get(dID);
  }

  function record(obj, key, tsMs, value) {
    if (!Number.isFinite(value)) return;
    const b = buffer(obj.dID);
    if (b.samples.size >= MAX_BUFFER) return;
    const ts = sec(tsMs);
    b.samples.set(`${key}\t${ts}`, [key, ts, Math.round(value * 1000) / 1000]);
    if (!obj.metaSent.has(key)) {
      obj.metaSent.add(key);
      b.meta[key] = seriesMeta(obj, key);
    }
  }

  function addEvent(dID, ev) {
    const b = buffer(dID);
    if (b.events.length >= MAX_BUFFER / 10) return;
    b.events.push({ ts: sec(), ...ev });
  }

  // ── Правила параметров ────────────────────────────────────────────────
  function condOk(obj, r) {
    if (r.condBroken) return false;
    if (!r.cond) return true;
    return SCN.evaluate(r.cond, {
      values: obj.values, now: now(), tzOffsetMin: SCN.DEFAULTS.tzOffsetMin, startedAt: obj.startedAt, mem: (obj.mem[r.id] = obj.mem[r.id] || {}),
    }) === true;
  }

  function windowStart(t, rule) {
    const len = rule.intervalMin * 60000;
    return t - (t % len);
  }

  function closeWindow(obj, r, t) {
    const { rule, st } = r;
    const win = st.win;
    if (!win) return;
    let value = aggregate(win, rule.agg);
    // Значений за интервал не было — последнее известное, если оно не старше двух интервалов
    if (value === null) {
      const cur = currentValue(obj, r);
      if (cur && t - cur.ts <= Math.max(2 * rule.intervalMin * 60000, 15 * 60000)) value = cur.num;
    }
    if (value !== null && (win.n > 0 || condOk(obj, r))) record(obj, r.id, win.start, value);
    st.win = null;
  }

  function currentValue(obj, r) {
    const requests = r.rule.request ? [r.rule.request] : REQUESTS;
    let best = null;
    for (const req of requests) {
      const v = obj.values[pointKey(req, r.rule.room, r.rule.item)];
      const num = v ? toNumber(v.value) : null;
      if (num !== null && (!best || v.ts > best.ts)) best = { num, ts: v.ts };
    }
    return best;
  }

  function onValue(obj, request, room, item, raw) {
    const t = now();
    obj.values[pointKey(request, room, item)] = { value: normalizeValue(raw), ts: t };
    const r = obj.rules.get(SC.paramId(room, item));
    if (!r || !r.rule.enabled || (r.rule.request && r.rule.request !== request)) return;
    const num = toNumber(raw);
    if (num === null || !condOk(obj, r)) return;
    const { rule, st } = r;
    if (rule.mode === 'interval') {
      const start = windowStart(t, rule);
      if (st.win && st.win.start !== start) closeWindow(obj, r, t);
      if (!st.win) st.win = { start, sum: 0, n: 0, min: Infinity, max: -Infinity, last: null };
      const w = st.win;
      w.sum += num; w.n++; w.min = Math.min(w.min, num); w.max = Math.max(w.max, num); w.last = num;
      return;
    }
    const changed = st.last === undefined
      || (rule.threshold > 0 ? Math.abs(num - st.last) >= rule.threshold - 1e-9 : num !== st.last);
    if (changed) {
      record(obj, r.id, t, num);
      st.last = num;
      st.lastTs = t;
    }
  }

  function tickRules(obj, t) {
    for (const r of obj.rules.values()) {
      const { rule, st } = r;
      if (!rule.enabled) continue;
      if (rule.mode === 'interval') {
        const start = windowStart(t, rule);
        if (st.win && st.win.start !== start) closeWindow(obj, r, t);
        // Интервал без значений: окно открывается само, чтобы закрыться последним известным
        if (!st.win) st.win = { start, sum: 0, n: 0, min: Infinity, max: -Infinity, last: null };
        continue;
      }
      // «При изменении» + раз в heartbeatMin: ровная линия тоже видна на графике
      if (rule.heartbeatMin > 0 && st.lastTs && t - st.lastTs >= rule.heartbeatMin * 60000) {
        const cur = currentValue(obj, r);
        if (cur && t - cur.ts <= DAY * 1000 && condOk(obj, r)) {
          record(obj, r.id, t, cur.num);
          st.last = cur.num;
        }
        st.lastTs = t;
      }
    }
  }

  function tickRegulators(obj, t) {
    if (t - obj.regAt < REGULATOR_SAMPLE_MS) return;
    obj.regAt = t;
    const ids = Object.keys(obj.config.regulators);
    if (!ids.length) return;
    const snap = automationSnapshot(obj.dID);
    for (const reg of snap?.regulators || []) {
      if (!obj.config.regulators[reg.id]?.enabled || !reg.enabled) continue;
      if (Number.isFinite(reg.measured)) record(obj, `reg|${reg.id}|measured`, t, reg.measured);
      if (Number.isFinite(reg.setpoint?.value)) record(obj, `reg|${reg.id}|setpoint`, t, reg.setpoint.value);
      record(obj, `reg|${reg.id}|demand`, t, DEMAND_VALUE[reg.demand] ?? 0);
    }
  }

  function tick() {
    const t = now();
    for (const obj of objects.values()) {
      try {
        tickRules(obj, t);
        tickRegulators(obj, t);
        if (t - obj.catalogAt >= CATALOG_REFRESH_MS) {
          refreshCatalog(obj).then(() => compileRules(obj))
            .catch((e) => log.logErrorMessage(`[statistics] - ${obj.dID}: точки объекта: ${e.message}`));
        }
      } catch (e) {
        log.logErrorMessage(`[statistics] - ${obj.dID}: таймер: ${e.message}`);
      }
    }
  }

  // ── Входы ─────────────────────────────────────────────────────────────
  const first = (v) => (Array.isArray(v) ? v[0] : v);

  function withObject(dID, fn) {
    if (!running || !dID) return;
    const obj = objects.get(dID);
    if (obj) return fn(obj);
    ensure(dID).then(fn).catch((e) => log.logErrorMessage(`[statistics] - ${dID}: ${e.message}`));
  }

  // Значение устройства: { type: 'post', request, payload: { room, item_name, item_value } }
  function onDevicePost(dID, message) {
    if (!message || message.type !== 'post' || !REQUESTS.includes(message.request)) return;
    const p = message.payload || {};
    const room = first(p.room);
    const item = first(p.item_name);
    if (!room || !item || p.item_value === undefined) return;
    withObject(dID, (obj) => onValue(obj, message.request, room, item, p.item_value));
  }

  // Команда (приложение, Telegram, автоматика): значение уставки или переключателя, ручная — событие
  function onCommand({ dID, message, source, result }) {
    if (!message || !['setpoints', 'system'].includes(message.request) || (result && result.ok === false)) return;
    const p = message.payload || {};
    const room = first(p.room);
    const item = message.request === 'setpoints'
      ? (p.setKey || p.item_name || (p.key !== undefined ? `s${p.key}` : null))
      : (p.item_name || p.key || null);
    const value = p.value !== undefined ? p.value : p.item_value;
    if (!room || !item || value === undefined) return;
    withObject(dID, (obj) => {
      onValue(obj, message.request, room, item, value);
      if (source !== 'automation' && obj.config.events.commands) {
        const m = seriesMeta(obj, SC.paramId(room, item));
        addEvent(dID, {
          type: 'command', source, ref: SC.paramId(room, item), title: m.title,
          value: typeof value === 'object' ? JSON.stringify(value) : value, text: p.username || null,
        });
      }
    });
  }

  function titleOf(dID, kind, id) {
    const snap = automationSnapshot(dID);
    const list = kind === 'regulator' ? snap?.regulators : snap?.scenarios;
    return (list || []).find((x) => x.id === id)?.title || id;
  }

  function onAutomation({ dID, id, ev, text, important, kind }) {
    if (!important || SKIP_JOURNAL.has(ev) || kind === 'object') return;
    withObject(dID, (obj) => {
      const type = kind === 'regulator' ? 'regulator' : 'scenario';
      if (!obj.config.events[type === 'regulator' ? 'regulators' : 'scenarios']) return;
      addEvent(dID, { type, source: 'automation', ref: id, title: titleOf(dID, kind, id), value: ev, text });
    });
  }

  function onNotification({ dID, payload }) {
    if (!payload) return;
    withObject(dID, (obj) => {
      if (!obj.config.events.notifications) return;
      addEvent(dID, {
        type: 'notification', source: payload.channel || null, ref: payload.id || null,
        title: [payload.roomTitle || payload.room, payload.title].filter(Boolean).join(': ') || payload.id,
        value: payload.status, text: payload.text || payload.message || null,
      });
    });
  }

  function onModes({ dID, active, text, actor, source }) {
    withObject(dID, (obj) => {
      if (!obj.config.events.modes) return;
      addEvent(dID, { type: 'mode', source: source || null, ref: null, title: 'Режимы', value: (active || []).join(','), text: [text, actor].filter(Boolean).join(' — ') });
    });
  }

  function onConnection(dID, up, source = 'nodered') {
    withObject(dID, (obj) => {
      if (!obj.config.events.connection) return;
      addEvent(dID, { type: 'connection', source, ref: null, title: source === 'nodered' ? 'Node-RED' : source, value: up ? 'up' : 'down', text: null });
    });
  }

  // ── Запись на диск ────────────────────────────────────────────────────
  function flushDID(dID) {
    const b = buffers.get(dID);
    if (!b || (!b.samples.size && !b.events.length && !Object.keys(b.meta).length)) return { samples: 0, events: 0 };
    const batch = { samples: [...b.samples.values()], events: b.events, meta: b.meta };
    buffers.set(dID, { samples: new Map(), events: [], meta: {} });
    try {
      return store.write(dID, batch, sec());
    } catch (e) {
      // Не записалось — вернуть в буфер (до MAX_BUFFER), следующая попытка через STATISTICS_FLUSH_SEC
      const nb = buffer(dID);
      for (const s of batch.samples) if (nb.samples.size < MAX_BUFFER) nb.samples.set(`${s[0]}\t${s[1]}`, s);
      nb.events.unshift(...batch.events.slice(0, MAX_BUFFER / 10));
      Object.assign(nb.meta, batch.meta);
      throw e;
    }
  }

  function flush() {
    let samples = 0;
    let events = 0;
    let failed = 0;
    for (const dID of [...buffers.keys()]) {
      try {
        const r = flushDID(dID);
        samples += r.samples;
        events += r.events;
      } catch (e) {
        failed++;
        log.logErrorMessage(`[statistics] - ${dID}: запись: ${e.message}`);
      }
    }
    if (samples || events) log.logDevMessage(`[statistics] - записано значений ${samples}, событий ${events}`);
    return { samples, events, failed };
  }

  // ── Обслуживание: сроки хранения и размер ─────────────────────────────
  function maintenance(force = false) {
    const t = now();
    if (!force && t - lastMaintenance < MAINTENANCE_EVERY_MS) return null;
    lastMaintenance = t;
    const ids = new Set([...store.listDIDs(), ...buffers.keys()]);
    let total = 0;
    for (const dID of ids) {
      try {
        if (!store.exists(dID)) continue;
        const r = store.prune(dID, sec(t), settings.retention);
        const n = r.samples + r.rollup_5m + r.rollup_1h + r.events;
        if (n) log.logInfoMessage(`[statistics] - ${dID}: удалено по сроку хранения ${n} записей`);
      } catch (e) {
        log.logErrorMessage(`[statistics] - ${dID}: обслуживание: ${e.message}`);
      }
    }
    const trimmed = enforceSize();
    for (const dID of ids) total += store.sizeOf(dID);
    return { total, trimmed };
  }

  // Все файлы вместе не больше STATISTICS_MAX_MB: самый большой теряет старейшие данные
  function enforceSize() {
    if (!settings.maxMB) return 0;
    const max = settings.maxMB * 1024 * 1024;
    let trimmed = 0;
    for (let guard = 0; guard < 20; guard++) {
      const sizes = store.listDIDs().map((dID) => [dID, store.sizeOf(dID)]).sort((a, b) => b[1] - a[1]);
      const total = sizes.reduce((s, [, n]) => s + n, 0);
      if (total <= max || !sizes.length) break;
      const [dID, size] = sizes[0];
      const days = store.trim(dID, Math.max(0, size - (total - max)));
      if (!days) break;
      trimmed += days;
      log.logInfoMessage(`[statistics] - ${dID}: превышен STATISTICS_MAX_MB (${settings.maxMB} МБ) — удалены старейшие данные (${days} сут.)`);
    }
    return trimmed;
  }

  // ── Приложение ────────────────────────────────────────────────────────
  function publicSettings() {
    return { flushSec: settings.flushSec, retention: settings.retention, maxMB: settings.maxMB };
  }

  async function getConfig(dID) {
    const obj = await ensure(dID);
    return { config: obj.config, notes: obj.notes, settings: publicSettings() };
  }

  async function applyChange(dID, action, data = {}, actor = null) {
    const obj = await ensure(dID);
    const { config, id } = SC.applyAction(obj.config, action, data);
    if (action === 'param' && config.params[id]?.condition) {
      const c = SCN.compileCondition(config.params[id].condition, obj.catalog);
      if (!c.ok) throw Object.assign(new Error(`Условие: ${c.errors.join('; ')}`), { code: 'BAD_CONDITION' });
    }
    await writeStatConfig(dID, config);
    obj.config = config;
    obj.notes = [];
    if (action === 'param' || action === 'deleteParam') {
      obj.metaSent.delete(id);
      compileRules(obj);
    }
    broadcast(dID, { config, settings: publicSettings() });
    log.logInfoMessage(`[statistics] - ${dID}: ${action} ${id || ''} (${actor?.username || '—'})`);
    return { id, config };
  }

  // { series: [ключи], from, to (секунды), points, period, events: true | [типы] }
  async function query(dID, q = {}) {
    const nowSec = sec();
    const to = Number.isFinite(q.to) ? Math.min(Math.floor(q.to), nowSec + 60) : nowSec;
    const span = PERIOD_SEC[q.period] || (Number.isFinite(q.from) ? Math.max(60, to - Math.floor(q.from)) : DAY);
    const from = to - span;
    const keys = (Array.isArray(q.series) ? q.series : []).map(String).slice(0, 16);
    if (!keys.length) throw Object.assign(new Error('Не выбраны параметры'), { code: 'NO_SERIES' });
    try { flushDID(dID); } catch (e) { log.logErrorMessage(`[statistics] - ${dID}: запись перед запросом: ${e.message}`); }
    const obj = await ensure(dID);
    const data = store.query(dID, { keys, from, to, points: q.points, resolution: q.resolution }, nowSec, settings.retention);
    for (const s of data.series) {
      if (!s.title) Object.assign(s, seriesMeta(obj, s.key));
    }
    let events = [];
    if (q.events) {
      const types = Array.isArray(q.events) ? q.events : null;
      events = store.events(dID, { from, to, types, limit: 500 });
    }
    return { from, to, ...data, events };
  }

  async function events(dID, q = {}) {
    try { flushDID(dID); } catch (e) { log.logErrorMessage(`[statistics] - ${dID}: запись перед запросом: ${e.message}`); }
    const nowSec = sec();
    const to = Number.isFinite(q.to) ? Math.floor(q.to) : nowSec;
    const from = Number.isFinite(q.from) ? Math.floor(q.from) : to - DAY;
    return { from, to, events: store.events(dID, { from, to, types: q.types, refs: q.refs, limit: q.limit }) };
  }

  async function info(dID) {
    try { flushDID(dID); } catch { /* сведения — и без записи */ }
    return { ...store.info(dID), settings: publicSettings() };
  }

  // ── Запуск и остановка ────────────────────────────────────────────────
  function start({ bus = null } = {}) {
    if (running) return;
    running = true;
    const every = (fn, ms) => {
      const h = setInterval(() => {
        try { fn(); } catch (e) { log.logErrorMessage(`[statistics] - ${e.message}`); }
      }, ms);
      h.unref?.();
      timers.push(h);
    };
    every(tick, TICK_MS);
    every(flush, settings.flushSec * 1000);
    every(() => maintenance(), MAINTENANCE_CHECK_MS);
    lastMaintenance = now() - MAINTENANCE_EVERY_MS + 10 * 60 * 1000; // первое — через 10 минут после старта
    if (bus) {
      timers.push(bus.on('automation', onAutomation), bus.on('notification', onNotification), bus.on('modes', onModes));
    }
    log.logInfoMessage(
      `[statistics] - статистика включена: ${settings.dir}, запись раз в ${settings.flushSec} с, ` +
      `хранение: значения ${settings.retention.rawDays} сут., 5 мин ${settings.retention.m5Days}, час ${settings.retention.h1Days}, ` +
      `события ${settings.retention.eventsDays}; предел ${settings.maxMB ? `${settings.maxMB} МБ` : 'нет'}`,
    );
  }

  function stop() {
    running = false;
    for (const h of timers.splice(0)) {
      if (typeof h === 'function') h();
      else clearInterval(h);
    }
    const r = flush();
    store.close();
    return r;
  }

  return {
    start, stop, tick, flush, maintenance, ensure, onDevicePost, onCommand, onAutomation, onNotification, onModes,
    onConnection, getConfig, applyChange, query, events, info, settings,
    get running() { return running; },
  };
}

// ── Синглтон: создаётся, только если STATISTICS_ENABLED=true (serverapp.js) ──
let instance = null;

function get() {
  if (!instance) {
    const settings = settingsFromEnv();
    const configStore = require('./configStore.js');
    const readData = async (dID, type) => (await configStore.readFileIfExists(dID, type))?.data || null;
    const wsManager = require('../classes/wsManager.js');
    const auth = require('./auth.js');
    instance = createStatisticsService({
      settings,
      store: require('./statisticsStore.js').createStatisticsStore({ dir: settings.dir }),
      readStatConfig: (dID) => readData(dID, 'statistics'),
      writeStatConfig: (dID, data) => configStore.writeFileSafely(configStore.resolveConfigPath(dID, 'statistics'), JSON.stringify(data, null, 2)),
      readConfig: (dID) => readData(dID, 'config'),
      readManifest: (dID) => readData(dID, 'devices'),
      automationSnapshot: (dID) => {
        const a = require('./automationService.js').get();
        return a.has(dID) ? a.snapshot(dID, { logLimit: 1 }) : null;
      },
      broadcast: (dID, payload) => {
        let sent = 0;
        for (const { clientId } of wsManager.getUserConnections('VUE_connections', dID)) {
          const s = auth.getSession(clientId);
          if (!s || s.dID !== dID) continue;
          if (wsManager.sendToConnection('VUE_connections', clientId, 'response', 'statisticsConfig', dID, payload)) sent++;
        }
        return sent;
      },
    });
  }
  return instance;
}

module.exports = { createStatisticsService, settingsFromEnv, toNumber, get, PERIOD_SEC };
