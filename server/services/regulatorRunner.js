// services/regulatorRunner.js
// Выполнение регуляторов одного объекта (dID) — исполнитель automationService рядом со сценариями
// (docs/regulators.md). Ввода-вывода нет: вызовы возвращают { commands, notes }.
//
// Каждые periodSec (и сразу при смене уставки, режима или сезона) регулятор:
//   измеряет (свёртка датчиков) → считает действующую уставку → решает «нагрев / охлаждение / в зоне»
//   → выставляет выходы каналов: вкл/выкл, уставку устройства, режим устройства.
// Команда уходит, только если значение отличается от отправленного раньше (или вышел repeatSec).
// Точки выходов захвачены регулятором (ctx.claims, kind: 'regulator'): сценарий старшего приоритета
// (защита) может их перехватить; ручная команда останавливает регулятор для точки на manualOverrideSec.
'use strict';

const REG = require('./regulatorEngine.js');
const { pointOf } = require('./scenarioRunner.js');

const STARTUP_GRACE_MS = 60 * 1000; // после старта «нет данных» не объявляется: ждём датчики
const SEASON_TEXT = { winter: 'зима', summer: 'лето', transition: 'межсезонье', off: 'выключен' };

function createRegulatorRunner(ctx) {
  let compiled = null;
  let catalog = { points: {} };
  let raw = null;
  let st = {}; // id → { demand, since, lastEval, out: { key: { value, ts } }, mem, noData, noSetpoint, measured, sp, season, forced }
  let out = { commands: [], notes: [] };

  const now = () => ctx.now();
  const log = (id, ev, text, important = true) => ctx.journal(id, ev, text, important);
  const settings = () => (compiled ? compiled.settings : REG.DEFAULT_SETTINGS);
  const byId = (id) => (compiled ? compiled.list.find((r) => r.id === id) : null);
  const label = (key) => {
    const p = pointOf(catalog, key);
    return `${p.room}/${p.item_name}`;
  };

  function flush() {
    const r = out;
    out = { commands: [], notes: [] };
    return r;
  }

  // Захват регулятора действует, пока он включён и работает (не «тест»)
  ctx.isActiveClaim = (cl) => {
    const reg = byId(cl.by);
    return Boolean(reg && reg.enabled && reg.mode === 'active');
  };

  function releaseAll(id) {
    const freed = [];
    for (const [key, cl] of Object.entries(ctx.claims)) {
      if (cl.kind === 'regulator' && cl.by === id) {
        delete ctx.claims[key];
        freed.push(key);
      }
    }
    return freed;
  }

  // ── Загрузка ──────────────────────────────────────────────────────────
  function load(nextRaw, nextCatalog, source) {
    const prev = compiled;
    raw = nextRaw && typeof nextRaw === 'object' ? nextRaw : { regulators: {} };
    catalog = nextCatalog || { points: {} };
    const c = REG.compile(raw, catalog);
    const freed = [];
    for (const id of Object.keys(st)) {
      const reg = c.list.find((x) => x.id === id);
      const changed = !prev || prev.raws[id] !== c.raws[id] || !reg;
      if (changed) delete st[id];
      if (!reg || !reg.enabled || reg.mode !== 'active') freed.push(...releaseAll(id));
    }
    // Состояние сохраняется, но настройки (сезон, периоды) могли смениться — пересчитать всех
    for (const s of Object.values(st)) s.forced = true;
    compiled = c;
    for (const [id, errs] of Object.entries(c.invalid)) log(id, 'ошибка', errs.join('; '));
    if (c.list.length || Object.keys(c.invalid).length || prev) {
      log('*', 'регуляторы', `${source}: ${c.list.length}, с ошибками ${Object.keys(c.invalid).length}`);
    }
    evalAll(true);
    return { ...flush(), freed };
  }

  // ── Выходы ────────────────────────────────────────────────────────────
  function blockedBy(reg, key) {
    const cl = ctx.claims[key];
    if (!cl) return null;
    if (cl.by === 'manual') return now() - cl.ts < reg.opt.overrideSec * 1000 ? 'ручное управление' : null;
    if (cl.kind === 'regulator' && cl.by === reg.id) return null;
    if (cl.priority <= reg.priority) return null;
    if (cl.kind === 'scenario') return ctx.isScenarioActive?.(cl) ? `сценарий «${cl.title || cl.by}»` : null;
    return null;
  }

  function want(reg, s, key, value, why) {
    if (!key || value === undefined || value === null) return;
    const last = s.out[key];
    const t = now();
    const repeatDue = reg.opt.repeatSec > 0 && last && t - last.ts >= reg.opt.repeatSec * 1000;
    if (last && last.value === value && !repeatDue) return;
    const blocked = blockedBy(reg, key);
    if (blocked) {
      log(reg.id, 'пропуск', `${label(key)}: точку держит ${blocked}`, false);
      return;
    }
    s.out[key] = { value, ts: t };
    if (reg.mode === 'test') {
      log(reg.id, 'тест', `${label(key)} ← ${JSON.stringify(value)} (${why})`);
      return;
    }
    const max = settings().maxCommandsPerMin;
    if (!ctx.rateOk(key, max)) {
      delete s.out[key]; // повторить, когда лимит отпустит
      if (!ctx.rateWarned[key]) {
        ctx.rateWarned[key] = true;
        const p = pointOf(catalog, key);
        out.notes.push({ severity: 'warning', title: 'Регуляторы', room: p.room, item_name: p.item_name, level: 1,
          message: `Слишком частые команды в ${label(key)} (больше ${max} в минуту) — проверьте регулятор «${reg.title}»` });
      }
      log(reg.id, 'ограничение', `${label(key)}: больше ${max} команд в минуту`);
      return;
    }
    const p = pointOf(catalog, key);
    ctx.claims[key] = { by: reg.id, kind: 'regulator', priority: reg.priority, title: reg.title, ts: t };
    out.commands.push({ key, request: p.request, room: p.room, item_name: p.item_name, value, by: reg.id, kind: 'regulator' });
    log(reg.id, 'команда', `${label(key)} ← ${JSON.stringify(value)} (${why})`);
  }

  // Канал: active — канал работает (нагрев / охлаждение), allowed — разрешён сезоном
  function applyChannel(reg, s, ch, { active, allowed, sp, measured, sign, dtSec, wasActive }) {
    if (!ch) return;
    if (ch.switchKey) want(reg, s, ch.switchKey, Boolean(active && allowed), active ? 'включить' : 'выключить');
    if (ch.mode && active && allowed && !wasActive) want(reg, s, ch.mode.key, ch.mode.value, 'режим устройства');
    // Уставка устройства: канал без вкл/выкл (термостат сам греет) — всегда, пока сезон разрешает;
    // с вкл/выкл (кондиционер) — пока канал работает
    if (ch.target && allowed && (active || !ch.switchKey) && measured !== null) {
      const mem = s.mem[ch.target.key] = s.mem[ch.target.key] || {};
      const prev = s.out[ch.target.key]?.value;
      const value = REG.targetOutput(ch.target, {
        sp, measured, deadband: reg.deadband, prev: typeof prev === 'number' ? prev : null, dtSec, mem, sign,
      });
      want(reg, s, ch.target.key, value, `${ch.target.algorithm}, уставка ${sp}, измерено ${measured}`);
    }
  }

  // ── Шаг регулятора ────────────────────────────────────────────────────
  function step(reg, force = false) {
    const t = now();
    const s = st[reg.id] = st[reg.id] || {
      demand: 'idle', since: t, lastEval: 0, out: {}, mem: {}, noData: false, noSetpoint: false,
      measured: null, sp: null, season: null, forced: false,
    };
    if (!reg.enabled) return;
    if (!force && !s.forced && t - s.lastEval < reg.periodSec * 1000) return;
    const dtSec = s.lastEval ? (t - s.lastEval) / 1000 : 0;
    s.lastEval = t;
    s.forced = false;
    const cfg = settings();

    const m = REG.aggregate(ctx.values, reg.measure.keys, t, { staleSec: reg.measure.staleSec, how: reg.measure.aggregate });
    s.measure = m;
    const sp = REG.effectiveSetpoint(reg, ctx.values, t, cfg);
    s.sp = sp;
    const season = reg.season === 'object' ? REG.seasonOf(cfg, ctx.values, t) : reg.season;
    if (season !== s.season) {
      if (s.season !== null) log(reg.id, 'сезон', SEASON_TEXT[season] || season);
      s.season = season;
    }
    const allowed = REG.allowedBy(season);

    // Нет уставки или данных датчиков
    const lost = !sp ? 'нет уставки' : (m.value === null || m.used < reg.measure.minValid
      ? `нет данных датчиков (свежих ${m.used} из ${m.total})` : null);
    if (lost) {
      s.measured = m.value;
      if (t - ctx.startedAt < STARTUP_GRACE_MS) return;
      if (!s.noData) {
        s.noData = true;
        log(reg.id, 'нет данных', `${lost}; ${reg.onNoData === 'off' ? 'выходы выключены' : 'выходы без изменений'}`);
        if (reg.mode === 'active') {
          out.notes.push({ severity: 'warning', level: 1, title: reg.title, room: reg.room,
            message: `Регулятор «${reg.title}»: ${lost}. ${reg.onNoData === 'off' ? 'Нагрев и охлаждение выключены.' : 'Выходы оставлены как есть.'}` });
        }
      }
      if (reg.onNoData === 'off') {
        if (s.demand !== 'idle') {
          s.demand = 'idle';
          s.since = t;
        }
        for (const ch of [reg.heat, reg.cool]) if (ch?.switchKey) want(reg, s, ch.switchKey, false, 'нет данных');
      }
      return;
    }
    if (s.noData) {
      s.noData = false;
      log(reg.id, 'данные есть', `измерено ${m.value}, уставка ${sp.value}`);
    }
    s.measured = m.value;

    let demand = REG.nextDemand(s.demand, m.value, sp.value, reg.deadband, allowed);
    if (demand !== s.demand) {
      const hold = (s.demand === 'idle' ? reg.opt.minOffSec : reg.opt.minOnSec) * 1000;
      // Сезон запретил канал — выключаем сразу; иначе — минимальное время в состоянии
      const forbidden = (s.demand === 'heat' && !allowed.heat) || (s.demand === 'cool' && !allowed.cool);
      if (!forbidden && t - s.since < hold) demand = s.demand;
    }
    const prevDemand = s.demand;
    if (demand !== s.demand) {
      s.demand = demand;
      s.since = t;
      log(reg.id, REG.demandText(demand, reg.kind), `измерено ${m.value}, уставка ${sp.value}${sp.parts.length ? ` (${sp.base}${sp.parts.map((p) => ` ${p.delta > 0 ? '+' : ''}${p.delta} ${p.what}`).join('')})` : ''}`);
    }
    applyChannel(reg, s, reg.heat, {
      active: demand === 'heat', allowed: allowed.heat, sp: sp.value, measured: m.value, sign: 1, dtSec, wasActive: prevDemand === 'heat',
    });
    applyChannel(reg, s, reg.cool, {
      active: demand === 'cool', allowed: allowed.cool, sp: sp.value, measured: m.value, sign: -1, dtSec, wasActive: prevDemand === 'cool',
    });
  }

  function evalAll(force = false) {
    if (!compiled) return;
    for (const reg of compiled.list) step(reg, force);
  }

  // Уставка, режим, сезон — пересчитать сразу; датчики — по периоду
  function onValues(changedKeys) {
    if (!compiled) return flush();
    for (const reg of compiled.list) if (reg.inputs.some((k) => changedKeys.includes(k))) step(reg, true);
    return flush();
  }

  // Окончилось ручное управление: регулятор забывает отправленное в точку и выставляет её снова
  function expireManual() {
    for (const [key, cl] of Object.entries(ctx.claims)) {
      if (cl.by !== 'manual') continue;
      for (const reg of compiled.list) {
        if (!reg.targets.includes(key) || cl.done.includes(reg.id) || now() - cl.ts < reg.opt.overrideSec * 1000) continue;
        cl.done.push(reg.id);
        const s = st[reg.id];
        if (s) {
          delete s.out[key];
          s.forced = true;
        }
      }
    }
  }

  function tick() {
    if (!compiled) return flush();
    expireManual();
    evalAll();
    return flush();
  }

  function manual(key) {
    const users = compiled ? compiled.list.filter((r) => r.targets.includes(key)) : [];
    if (!users.length) return 0;
    return Math.max(...users.map((r) => r.opt.overrideSec));
  }

  function manualDone(key, cl) {
    const users = compiled ? compiled.list.filter((r) => r.targets.includes(key)) : [];
    return users.every((r) => cl.done.includes(r.id));
  }

  // Точку отпустил сценарий: регулятор выставит её заново на следующем шаге
  function released(key) {
    if (!compiled) return;
    for (const reg of compiled.list) {
      const s = st[reg.id];
      if (s && reg.targets.includes(key)) {
        delete s.out[key];
        s.forced = true;
      }
    }
  }

  function snapshot() {
    if (!compiled) return { regulators: [], regulatorsInvalid: {} };
    const t = now();
    return {
      regulators: compiled.list.map((reg) => {
        const s = st[reg.id] || {};
        return {
          id: reg.id, title: reg.title, room: reg.room, kind: reg.kind, enabled: reg.enabled, mode: reg.mode,
          demand: s.demand || 'idle', since: s.since ? new Date(s.since).toISOString() : null,
          measured: s.measured ?? null, used: s.measure?.used ?? 0, total: reg.measure.keys.length,
          setpoint: s.sp || null, season: s.season || null, noData: Boolean(s.noData),
          outputs: Object.fromEntries(Object.entries(s.out || {}).map(([k, v]) => [k, { value: v.value, at: new Date(v.ts).toISOString() }])),
          nextEvalSec: s.lastEval ? Math.max(0, Math.round((s.lastEval + reg.periodSec * 1000 - t) / 1000)) : 0,
        };
      }),
      regulatorsInvalid: compiled.invalid,
      season: REG.seasonOf(compiled.settings, ctx.values, t),
    };
  }

  return {
    load, onValues, tick, manual, manualDone, released, snapshot, flush,
    get raw() { return raw; },
    get compiled() { return compiled; },
  };
}

module.exports = { createRegulatorRunner };
