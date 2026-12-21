// services/scenarioRunner.js
// Выполнение сценариев одного объекта (dID): переходы, приоритеты, ручное управление, лимит
// команд, отложенные действия и повторы. Перенесено из движка Node-RED (nodeRed/functions/
// scnEngine.js), поведение то же (docs/scenarios.md). Ввода-вывода нет: каждый вызов возвращает
// { commands, notes } — их выполняет automationService.
//
// ctx — общее состояние автоматики объекта (его же используют регуляторы):
//   { dID, values: { key: { value, ts } }, claims: { key: захват }, rate, rateWarned, startedAt,
//     now(), journal(id, ev, text, important) }
// Захват точки: { by: id | 'manual', kind: 'scenario' | 'regulator', priority, state, ts, done? }.
'use strict';

const SCN = require('./scenarioEngine.js');

const STARTUP_GRACE_MS = 60 * 1000; // после старта onUnknown: 'else' не срабатывает, ждём данные

function pointOf(catalog, key) {
  const p = catalog?.points?.[key];
  if (p) return p;
  const [request, room, item_name] = String(key).split('|');
  return { request, room, item_name, writable: request !== 'sensors', source: 'virtual' };
}

function createScenarioRunner(ctx) {
  let compiled = null;
  let catalog = { points: {} };
  let raw = null;
  let st = {}; // id → { active, since, mem, pending, lastRun }
  let out = { commands: [], notes: [] };

  const now = () => ctx.now();
  const log = (id, ev, text, important = true) => ctx.journal(id, ev, text, important);
  const findSc = (id) => (compiled ? compiled.list.find((x) => x.id === id) : null);
  const settings = () => (compiled ? compiled.settings : SCN.DEFAULTS);

  // Захват сценария действует, пока сценарий включён и в том же состоянии (для регуляторов)
  ctx.isScenarioActive = (cl) => {
    const holder = findSc(cl.by);
    const hs = st[cl.by];
    return Boolean(holder && holder.enabled && hs && hs.active === cl.state);
  };

  function flush() {
    const r = out;
    out = { commands: [], notes: [] };
    return r;
  }

  // ── Загрузка ──────────────────────────────────────────────────────────
  // Состояние неизменённых сценариев сохраняется; изменённые и удалённые начинают заново
  function load(nextRaw, nextCatalog, source) {
    const prev = compiled;
    raw = nextRaw && typeof nextRaw === 'object' ? nextRaw : { scenarios: {} };
    catalog = nextCatalog || { points: {} };
    const c = SCN.compile(raw, catalog);
    for (const id of Object.keys(st)) {
      if (!prev || !c.raws[id] || prev.raws[id] !== c.raws[id] || !c.list.find((x) => x.id === id)) delete st[id];
    }
    for (const [key, cl] of Object.entries(ctx.claims)) {
      if (cl.kind === 'scenario' && !st[cl.by]) delete ctx.claims[key];
    }
    compiled = c;
    for (const [id, errs] of Object.entries(c.invalid)) log(id, 'ошибка', errs.join('; '));
    log('*', 'загружено', `${source}: сценариев ${c.list.length}, с ошибками ${Object.keys(c.invalid).length}`);
    evalAll();
    return flush();
  }

  // ── Команды ───────────────────────────────────────────────────────────
  // Точку держит сценарий (или регулятор) старшего приоритета, пока его состояние не сменилось;
  // после ручной команды — каждый сценарий ждёт свой manualOverrideSec
  function blockedBy(sc, key) {
    const cl = ctx.claims[key];
    if (!cl) return null;
    if (cl.by === 'manual') return now() - cl.ts < sc.opt.overrideSec * 1000 ? 'ручное управление' : null;
    if (cl.kind === 'scenario' && cl.by === sc.id) return null;
    if (cl.priority <= sc.priority) return null;
    if (cl.kind === 'regulator') return ctx.isActiveClaim?.(cl) ? `регулятор «${cl.title || cl.by}»` : null;
    const holder = findSc(cl.by);
    const hs = st[cl.by];
    return holder && holder.enabled && hs && hs.active === cl.state ? `сценарий «${holder.title}»` : null;
  }

  // Сценарий снова применяет текущее состояние к точке (точку отпустили)
  function reapply(sc, key) {
    const s = st[sc.id];
    if (!sc.enabled || !s || s.active === null) return;
    for (const act of (s.active ? sc.then : sc.else)) {
      if (act && act.k === 'set' && act.key === key && !act.delaySec) execSet(sc, act, s.active);
    }
  }

  function releaseClaims(sc, state) {
    const keep = new Set((state ? sc.then : sc.else).filter((a) => a && a.k === 'set').map((a) => a.key));
    const freed = [];
    for (const [key, cl] of Object.entries(ctx.claims)) {
      if (cl.kind === 'scenario' && cl.by === sc.id && !keep.has(key)) {
        delete ctx.claims[key];
        freed.push(key);
      }
    }
    return freed;
  }

  function execSet(sc, act, state) {
    const point = pointOf(catalog, act.key);
    const why = blockedBy(sc, act.key);
    if (why) {
      log(sc.id, 'пропуск', `${point.item_name}: точку держит ${why}`, false);
      return;
    }
    const value = SCN.actionValue(act, ctx.values);
    if (value === undefined) {
      log(sc.id, 'пропуск', `${point.item_name}: нет значения источника`);
      return;
    }
    if (sc.mode === 'test') {
      log(sc.id, 'тест', `${point.room}/${point.item_name} ← ${JSON.stringify(value)}`);
      return;
    }
    const s = settings();
    if (!ctx.rateOk(act.key, s.maxCommandsPerMin)) {
      if (!ctx.rateWarned[act.key]) {
        ctx.rateWarned[act.key] = true;
        out.notes.push({ severity: 'warning', title: 'Сценарии', room: point.room, item_name: point.item_name, level: 1,
          message: `Слишком частые команды в ${point.room}/${point.item_name} (больше ${s.maxCommandsPerMin} в минуту) — проверьте сценарии` });
      }
      log(sc.id, 'ограничение', `${point.item_name}: больше ${s.maxCommandsPerMin} команд в минуту`);
      return;
    }
    ctx.claims[act.key] = { by: sc.id, kind: 'scenario', priority: sc.priority, title: sc.title, state, ts: now() };
    out.commands.push({ key: act.key, request: point.request, room: point.room, item_name: point.item_name, value, by: sc.id, kind: 'scenario' });
    log(sc.id, 'команда', `${point.room}/${point.item_name} ← ${JSON.stringify(value)}`);
  }

  function exec(sc, act, state, flags = {}) {
    if (act.k === 'set') return execSet(sc, act, state);
    if (act.k === 'notify') {
      if (flags.start || flags.repeat) return undefined; // оповещения — только на настоящем переходе
      if (sc.mode === 'test') return log(sc.id, 'тест', `оповещение: ${act.text}`);
      out.notes.push({ message: act.text, severity: act.severity, level: act.level, title: sc.title });
      log(sc.id, 'оповещение', act.text);
    }
    return undefined;
  }

  function runActions(sc, s, state, flags) {
    s.lastRun = now();
    for (const act of (state ? sc.then : sc.else)) {
      if (!act) continue;
      if (act.delaySec > 0) {
        if (!flags.repeat) s.pending.push({ at: now() + act.delaySec * 1000, act, state }); // повтор отложенные не трогает
        continue;
      }
      exec(sc, act, state, flags);
    }
  }

  // ── Вычисление сценария ───────────────────────────────────────────────
  function step(sc) {
    if (!sc.enabled) return;
    const t = now();
    const s = st[sc.id] = st[sc.id] || { active: null, since: t, mem: {}, pending: [], lastRun: 0 };
    let r = SCN.evaluate(sc.when, { values: ctx.values, now: t, tzOffsetMin: settings().tzOffsetMin, startedAt: ctx.startedAt, mem: s.mem });
    if (r === null) {
      if (sc.opt.onUnknown !== 'else' || t - ctx.startedAt < STARTUP_GRACE_MS) return;
      r = false;
    }
    if (s.active === null) {
      s.active = r;
      s.since = t;
      log(sc.id, r ? 'старт: активен' : 'старт: неактивен', sc.opt.onStart === 'apply' ? 'применено' : 'без действий');
      if (sc.opt.onStart === 'apply') runActions(sc, s, r, { start: true });
      return;
    }
    if (r !== s.active) {
      const hold = (s.active ? sc.opt.minOnSec : sc.opt.minOffSec) * 1000;
      if (t - s.since < hold) return; // минимальное время в состоянии
      s.active = r;
      s.since = t;
      s.pending = s.pending.filter((p) => p.state === r); // отложенные действия прежнего состояния отменяются
      log(sc.id, r ? 'сработал' : 'отпустил', r ? 'then' : 'else');
      const freed = releaseClaims(sc, r);
      runActions(sc, s, r, {});
      // Освобождённые точки применяют другие сценарии (старший приоритет — первым) и регуляторы
      for (const key of freed) {
        released(key, sc);
        if (!ctx.claims[key]) ctx.onReleased?.(key);
      }
      return;
    }
    if (sc.opt.repeatSec > 0 && t - s.lastRun >= sc.opt.repeatSec * 1000) runActions(sc, s, r, { repeat: true });
  }

  // Точку отпустили (сценарий сменил состояние, регулятор выключен): её применяет следующий
  function released(key, except = null) {
    if (!compiled) return;
    for (const other of compiled.list) {
      if (other !== except && other.targets.includes(key) && !ctx.claims[key]) reapply(other, key);
    }
  }

  // Точку отпустил регулятор (выключен, удалён) — сценарии применяют своё состояние сразу
  function releasedNow(key) {
    released(key);
    return flush();
  }

  function runPending() {
    for (const sc of compiled.list) {
      const s = st[sc.id];
      if (!s || !s.pending.length) continue;
      const due = s.pending.filter((p) => p.at <= now());
      s.pending = s.pending.filter((p) => p.at > now());
      for (const p of due) if (p.state === s.active && sc.enabled) exec(sc, p.act, p.state, {});
    }
  }

  // Окончилось ручное управление для сценария → он применяет своё состояние к точке
  function expireManual() {
    for (const [key, cl] of Object.entries(ctx.claims)) {
      if (cl.by !== 'manual') continue;
      const users = compiled.list.filter((sc) => sc.targets.includes(key));
      for (const sc of users) {
        if (cl.done.includes(sc.id) || now() - cl.ts < sc.opt.overrideSec * 1000) continue;
        cl.done.push(sc.id);
        reapply(sc, key);
        if (ctx.claims[key] !== cl) break; // точку занял сценарий
      }
    }
  }

  // Ручная команда (приложение, Telegram) в точку сценариев: сценарии не меняют её overrideSec.
  // → самый долгий срок, сек; 0 — точку сценарии не трогают
  function manual(key) {
    const users = compiled ? compiled.list.filter((sc) => sc.targets.includes(key)) : [];
    if (!users.length) return 0;
    return Math.max(...users.map((sc) => sc.opt.overrideSec));
  }

  // Ручной захват отпускают все сценарии и регуляторы, когда их сроки вышли (automationService)
  function manualDone(key, cl) {
    const users = compiled ? compiled.list.filter((sc) => sc.targets.includes(key)) : [];
    return users.every((sc) => cl.done.includes(sc.id));
  }

  function evalAll() {
    if (!compiled) return;
    for (const sc of compiled.list) step(sc);
  }

  // changedKeys — изменившиеся точки (пересчитываются только сценарии с ними)
  function onValues(changedKeys) {
    if (!compiled) return flush();
    for (const sc of compiled.list) if (sc.refs.some((k) => changedKeys.includes(k))) step(sc);
    return flush();
  }

  function tick() {
    if (!compiled) return flush();
    expireManual();
    runPending();
    evalAll();
    return flush();
  }

  function recalc() {
    evalAll();
    return flush();
  }

  function snapshot() {
    if (!compiled) return { scenarios: [], invalid: {} };
    return {
      scenarios: compiled.list.map((sc) => {
        const s = st[sc.id] || {};
        return {
          id: sc.id, title: sc.title, enabled: sc.enabled, mode: sc.mode, priority: sc.priority,
          active: s.active === undefined ? null : s.active,
          since: s.since ? new Date(s.since).toISOString() : null,
          pending: (s.pending || []).length,
        };
      }),
      invalid: compiled.invalid,
    };
  }

  return {
    load, onValues, tick, recalc, manual, manualDone, released, releasedNow, snapshot, flush,
    get raw() { return raw; },
    get compiled() { return compiled; },
  };
}

module.exports = { createScenarioRunner, STARTUP_GRACE_MS, pointOf };
