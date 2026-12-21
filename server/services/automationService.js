// services/automationService.js
// Автоматика объектов на сервере: сценарии (и регуляторы) выполняет сервер, Node-RED — только
// слой устройств (rules.md, «Разделение ответственности»). Подробно — docs/scenarios.md, раздел 5.
//
//   значения устройств   messageStore (post от Node-RED и мостов Modbus) ─▶ onDevicePost
//   ручные команды       commandGateway (приложение, Telegram)          ─▶ onCommand
//   режимы работы        modeService.change                              ─▶ onModes
//   правка сценариев     scenarioService.applyChange                     ─▶ onScenarios
//   описание устройств   deviceCatalog.accept                            ─▶ refreshCatalog
//   таймер               каждые tickMs: время суток, forSec, stale, задержки, повторы
//                           │
//                           ▼  объект (dID): ctx (значения, захваты точек, лимит, журнал)
//                              ├─ сценарии (scenarioRunner)
//                              └─ регуляторы (regulatorRunner, docs/regulators.md)
//                           │
//   команды  ─▶ execute → commandGateway (config-файл, Node-RED, Modbus), source: 'automation'
//   оповещения ─▶ notify → notifyService.dispatch
//
// AUTOMATION_ENGINE=server (по умолчанию) — выполняет сервер; nodered — как раньше, движок Node-RED
// (сервер только хранит сценарии). Переходный выключатель: два движка сразу не работают.
'use strict';

const fs = require('fs/promises');
const logger = require('./logger.js');
const bus = require('./eventBus.js');
const SCN = require('./scenarioEngine.js');
const { buildCatalog, initialValues, normalizeValue, pointKey, REQUESTS } = require('./scenarioCatalog.js');
const { createScenarioRunner } = require('./scenarioRunner.js');
const { createRegulatorRunner } = require('./regulatorRunner.js');

const TICK_MS = 5000;
const CATALOG_CHECK_MS = 60 * 1000;
const LOG_SIZE = 200;

function engineFromEnv(env = process.env) {
  return String(env.AUTOMATION_ENGINE || 'server').trim().toLowerCase() === 'nodered' ? 'nodered' : 'server';
}

function createAutomationService({
  enabled = true,
  readScenarios,          // async dID → { settings, scenarios } | null
  readRegulators = async () => null, // async dID → { settings, regulators } | null
  readConfig,             // async dID → config-файл | null
  readManifest,           // async dID → описание устройств | null
  readModes,              // async dID → [id активных режимов] | null
  listDIDs = async () => [], // dID, у которых есть сценарии или регуляторы (запуск при старте)
  execute,                // async ({ dID, message, clientId, source }) → { ok, error? }
  notify,                 // async (сообщение notify) → результат
  now = Date.now,
  tickMs = TICK_MS,
  catalogCheckMs = CATALOG_CHECK_MS,
  log = logger,
  onJournal = (dID, entry) => bus.emit('automation', { dID, ...entry }), // наблюдатели (статистика)
} = {}) {
  const objects = new Map(); // dID → { ctx, units, catalog, catalogAt, queue }
  const pending = new Map(); // dID → Promise создания
  let timer = null;

  // ── Объект ────────────────────────────────────────────────────────────
  function createCtx(dID) {
    const ctx = {
      dID, values: {}, claims: {}, rate: {}, rateWarned: {}, startedAt: now(), log: [],
      now,
      journal(id, ev, text, important = true) {
        const e = { t: new Date(now()).toISOString(), id, ev, text };
        ctx.log.push(e);
        if (ctx.log.length > LOG_SIZE) ctx.log.splice(0, ctx.log.length - LOG_SIZE);
        if (important) log.logInfoMessage(`[automation] - ${dID}: ${id}: ${ev}${text ? ` — ${text}` : ''}`);
        try {
          onJournal(dID, { ...e, important, kind: ctx.kindOf(id) });
        } catch (err) {
          log.logErrorMessage(`[automation] - наблюдатель журнала: ${err.message}`);
        }
      },
      rateOk(key, maxPerMin) {
        const t = now();
        const list = (ctx.rate[key] || []).filter((x) => t - x < 60000);
        ctx.rate[key] = list;
        if (list.length < maxPerMin) {
          list.push(t);
          delete ctx.rateWarned[key];
          return true;
        }
        return false;
      },
      isActiveClaim: () => false, // уточняют регуляторы
      kindOf: (id) => (id === '*' ? 'object' : 'scenario'), // уточняет create: регулятор или сценарий
    };
    return ctx;
  }

  async function loadCatalog(dID) {
    const [config, manifest] = await Promise.all([readConfig(dID), readManifest(dID)]);
    return { catalog: buildCatalog(config, manifest), config };
  }

  async function create(dID) {
    const ctx = createCtx(dID);
    const { catalog, config } = await loadCatalog(dID);
    Object.assign(ctx.values, initialValues(config, { now: now() }));
    const active = await readModes(dID);
    if (Array.isArray(active)) {
      for (const [key, value] of Object.entries(SCN.modeValues(active))) ctx.values[key] = { value, ts: now() };
    }
    const scenarios = createScenarioRunner(ctx);
    const regulators = createRegulatorRunner(ctx);
    const units = [scenarios, regulators];
    const obj = { dID, ctx, scenarios, regulators, units, catalog, catalogAt: now(), queue: Promise.resolve() };
    // Точку отпустил сценарий — её снова выставляет регулятор (и наоборот, loadRegulators)
    ctx.onReleased = (key) => regulators.released(key);
    ctx.kindOf = (id) => {
      if (id === '*') return 'object';
      return regulators.compiled?.list.some((r) => r.id === id) || (regulators.raw?.regulators && id in regulators.raw.regulators)
        ? 'regulator' : 'scenario';
    };
    objects.set(dID, obj);
    const [scnRaw, regRaw] = await Promise.all([readScenarios(dID), readRegulators(dID)]);
    dispatch(obj, scenarios.load(scnRaw, catalog, 'старт'));
    loadRegulators(obj, regRaw, 'старт');
    return obj;
  }

  // Объект создаётся один раз, даже если события пришли одновременно
  function ensure(dID) {
    if (!enabled) return Promise.resolve(null);
    if (objects.has(dID)) return Promise.resolve(objects.get(dID));
    if (!pending.has(dID)) {
      const p = create(dID).finally(() => pending.delete(dID));
      pending.set(dID, p);
    }
    return pending.get(dID);
  }

  // ── Выполнение команд и оповещений ────────────────────────────────────
  // Команды объекта уходят по очереди: следующая — после ответа на предыдущую
  function dispatch(obj, result) {
    if (!result) return;
    for (const c of result.commands || []) {
      obj.queue = obj.queue.then(() => sendCommand(obj, c)).catch((e) => {
        log.logErrorMessage(`[automation] - ${obj.dID}: команда ${c.room}/${c.item_name}: ${e.message}`);
      });
    }
    for (const n of result.notes || []) {
      Promise.resolve()
        .then(() => notify({ type: 'message', request: 'notify', name: obj.dID, payload: n }, { source: 'automation' }))
        .catch((e) => log.logErrorMessage(`[automation] - ${obj.dID}: оповещение: ${e.message}`));
    }
  }

  async function sendCommand(obj, c) {
    const payload = { room: c.room, item_name: c.item_name, value: c.value, source: c.kind, [c.kind]: c.by };
    if (c.request === 'setpoints') payload.setKey = c.item_name;
    if (c.request === 'system') payload.value_type = typeof c.value === 'boolean' ? 'bool' : undefined;
    const message = { type: 'post', request: c.request, name: obj.dID, payload };
    const r = await execute({ dID: obj.dID, message, clientId: null, source: 'automation' });
    if (!r || !r.ok) obj.ctx.journal(c.by, 'ошибка команды', `${c.room}/${c.item_name}: ${r?.error || 'нет ответа'}`);
    return r;
  }

  function loadRegulators(obj, raw, source) {
    const r = obj.regulators.load(raw, obj.catalog, source);
    dispatch(obj, r);
    for (const key of r.freed || []) dispatch(obj, obj.scenarios.releasedNow(key));
  }

  function each(obj, fn) {
    for (const u of obj.units) dispatch(obj, fn(u));
  }

  // ── Входы ─────────────────────────────────────────────────────────────
  // Значения устройств: { type: 'post', request, payload: { room, item_name, item_value } }
  function onDevicePost(dID, message) {
    const obj = objects.get(dID);
    if (!obj || !message || message.type !== 'post' || !REQUESTS.includes(message.request)) return;
    const p = message.payload || {};
    const room = Array.isArray(p.room) ? p.room[0] : p.room;
    const item = Array.isArray(p.item_name) ? p.item_name[0] : p.item_name;
    if (!room || !item || p.item_value === undefined) return;
    setValues(obj, [[pointKey(message.request, room, item), normalizeValue(p.item_value)]]);
  }

  function setValues(obj, list) {
    const changed = [];
    for (const [key, value] of list) {
      const prev = obj.ctx.values[key];
      if (!prev || prev.value !== value) changed.push(key);
      obj.ctx.values[key] = { value, ts: now() };
    }
    if (changed.length) each(obj, (u) => u.onValues(changed));
    return changed;
  }

  // Команда прошла через commandGateway. Своя (source: 'automation') — только значение;
  // чужая (приложение, Telegram) — ручное управление: сценарии и регуляторы ждут свой срок.
  function onCommand({ dID, message, source, result }) {
    const obj = objects.get(dID);
    if (!obj || !message || !['setpoints', 'system'].includes(message.request)) return;
    if (result && result.ok === false) return;
    const p = message.payload || {};
    const room = Array.isArray(p.room) ? p.room[0] : p.room;
    const item = message.request === 'setpoints'
      ? (p.setKey || p.item_name || (p.key !== undefined ? `s${p.key}` : null))
      : (p.item_name || p.key || null);
    if (!room || !item) return;
    const key = pointKey(message.request, room, item);
    const value = p.value !== undefined ? p.value : p.item_value;
    const point = obj.catalog.points[key];
    // Значение, которое хранит сервер (уставка, переключатель без устройства), известно сразу;
    // состояние устройства придёт от него самого
    const stored = message.request === 'setpoints' || !point || point.source !== 'devices';
    if (source === 'automation') {
      if (stored && value !== undefined) setValues(obj, [[key, normalizeValue(value)]]);
      return;
    }
    const sec = Math.max(0, ...obj.units.map((u) => u.manual(key) || 0));
    if (sec > 0) {
      obj.ctx.claims[key] = { by: 'manual', ts: now(), done: [] };
      obj.ctx.journal('*', 'ручное управление', `${room}/${item}: автоматика не меняет точку до ${Math.round(sec / 60)} мин (у каждого свой срок)`);
    }
    if (stored && value !== undefined) setValues(obj, [[key, normalizeValue(value)]]);
  }

  function onModes(dID, active) {
    const obj = objects.get(dID);
    if (!obj) return;
    const list = Object.entries(SCN.modeValues(active));
    const changed = setValues(obj, list);
    obj.ctx.journal('*', 'режимы', active.length ? active.join(', ') : 'ни один не выбран', changed.length > 0);
  }

  async function onScenarios(dID, data) {
    if (!enabled) return;
    const existed = objects.has(dID);
    const obj = await ensure(dID);
    if (existed) dispatch(obj, obj.scenarios.load(data, obj.catalog, 'правка'));
  }

  async function onRegulators(dID, data) {
    if (!enabled) return;
    const existed = objects.has(dID);
    const obj = await ensure(dID);
    if (existed) loadRegulators(obj, data, 'правка');
  }

  async function refreshCatalog(dID, { force = false } = {}) {
    const obj = objects.get(dID);
    if (!obj) return false;
    obj.catalogAt = now();
    const { catalog } = await loadCatalog(dID);
    if (!force && catalog.signature === obj.catalog.signature) return false;
    obj.catalog = catalog;
    obj.ctx.journal('*', 'точки объекта', `точек ${Object.keys(catalog.points).length}`, false);
    dispatch(obj, obj.scenarios.load(obj.scenarios.raw, catalog, 'новые точки объекта'));
    loadRegulators(obj, obj.regulators.raw, 'новые точки объекта');
    return true;
  }

  // ── Таймер ────────────────────────────────────────────────────────────
  function expireManual(obj) {
    for (const [key, cl] of Object.entries(obj.ctx.claims)) {
      if (cl.by !== 'manual') continue;
      if (obj.units.every((u) => u.manualDone(key, cl))) delete obj.ctx.claims[key];
    }
  }

  function tickObject(obj) {
    each(obj, (u) => u.tick());
    expireManual(obj);
    if (now() - obj.catalogAt >= catalogCheckMs) {
      refreshCatalog(obj.dID).catch((e) => log.logErrorMessage(`[automation] - ${obj.dID}: точки объекта: ${e.message}`));
    }
  }

  function tick() {
    for (const obj of objects.values()) {
      try {
        tickObject(obj);
      } catch (e) {
        log.logErrorMessage(`[automation] - ${obj.dID}: таймер: ${e.message}`);
      }
    }
  }

  async function start() {
    if (!enabled) {
      log.logInfoMessage('[automation] - сценарии выполняет Node-RED (AUTOMATION_ENGINE=nodered)');
      return 0;
    }
    const ids = await listDIDs();
    for (const dID of ids) {
      try {
        await ensure(dID);
      } catch (e) {
        log.logErrorMessage(`[automation] - ${dID}: запуск: ${e.message}`);
      }
    }
    if (!timer) {
      timer = setInterval(tick, tickMs);
      timer.unref?.();
    }
    log.logInfoMessage(`[automation] - сценарии выполняет сервер: объектов ${objects.size}, таймер ${tickMs / 1000} с`);
    return objects.size;
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  // Для приложения и диагностики: состояние сценариев, захваты точек, журнал
  function snapshot(dID, { logLimit = 50 } = {}) {
    const obj = objects.get(dID);
    if (!obj) {
      return { engine: enabled ? 'server' : 'nodered', running: false, scenarios: [], invalid: {}, regulators: [], regulatorsInvalid: {}, claims: {}, log: [] };
    }
    return {
      engine: 'server', running: true, startedAt: new Date(obj.ctx.startedAt).toISOString(),
      ...obj.scenarios.snapshot(), ...obj.regulators.snapshot(), claims: obj.ctx.claims, log: obj.ctx.log.slice(-logLimit),
    };
  }

  // Ждать выполнения отправленных команд (тесты, остановка)
  async function idle(dID) {
    const obj = objects.get(dID);
    if (obj) await obj.queue;
  }

  return {
    enabled, start, stop, tick, ensure, onDevicePost, onCommand, onModes, onScenarios, onRegulators, refreshCatalog,
    snapshot, idle, has: (dID) => objects.has(dID),
  };
}

// ── Синглтон ─────────────────────────────────────────────────────────────
let instance = null;
// commandGateway создаёт serverapp.js (ему нужны broadcast и мосты) и передаёт сюда
let executor = async () => ({ ok: false, error: 'commandGateway не подключён' });

function setExecutor(fn) {
  executor = fn;
}

function get() {
  if (!instance) {
    const configStore = require('./configStore.js');
    const { dataDir } = require('./envLoader.js');
    const readData = async (dID, type) => {
      const f = await configStore.readFileIfExists(dID, type);
      return f ? f.data : null;
    };
    instance = createAutomationService({
      enabled: engineFromEnv() === 'server',
      readScenarios: (dID) => readData(dID, 'scenarios'),
      readRegulators: (dID) => readData(dID, 'regulators'),
      readConfig: (dID) => readData(dID, 'config'),
      readManifest: (dID) => readData(dID, 'devices'),
      readModes: async (dID) => (await require('./modeService.js').get().getState(dID)).active,
      listDIDs: async () => {
        const files = await fs.readdir(dataDir()).catch(() => []);
        return [...new Set(files.map((f) => /^(.+)_(scenarios|regulators)\.json$/.exec(f)?.[1]).filter(Boolean))];
      },
      execute: (args) => executor(args),
      notify: (msg, opts) => require('./notifyService.js').dispatch(msg, opts),
    });
  }
  return instance;
}

module.exports = { createAutomationService, engineFromEnv, get, setExecutor, TICK_MS };
