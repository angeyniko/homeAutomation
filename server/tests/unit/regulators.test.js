// Регуляторы (docs/regulators.md): формат (regulatorStore), расчёт (regulatorEngine) и выполнение
// на сервере (regulatorRunner в automationService) — вместе со сценариями.
'use strict';

const { validateRegulator, validateSettings } = require('../../services/regulatorStore');
const REG = require('../../services/regulatorEngine');
const { createAutomationService } = require('../../services/automationService');

const P = (room, item) => ({ room, item });

let clock;
const at = (hhmm, date = '2026-12-21') => { clock = Date.parse(`${date}T${hhmm}:00+03:00`); };
const advance = (sec) => { clock += sec * 1000; };
beforeEach(() => at('12:00'));

const CONFIG = {
  room02: {
    sensors: { dTemp01: {}, dTemp02: {}, dTempOut: {} },
    setpoints: { sTemp02: { value: 22 }, sCurSetpoint02: { value: 20 }, sAcTemp02: {} },
    system: { aHeat02: { value: false, type: 'bool' }, aAc02: { value: false, type: 'bool' }, aAcMode02: {} },
  },
};
const PERIODS = [
  { id: 'night', title: 'Ночь', from: '23:00', to: '06:00' },
  { id: 'morning', title: 'Утро', from: '06:00', to: '09:00' },
];
const base = (over = {}) => ({
  id: 'r1', title: 'Спальня', room: 'room02',
  measure: { points: [P('room02', 'dTemp01'), P('room02', 'dTemp02')] },
  setpoint: { point: P('room02', 'sTemp02') },
  deadband: 0.3,
  heat: { switch: P('room02', 'aHeat02') },
  ...over,
});
const fileOf = (regs, settings = {}) => ({
  settings: validateSettings({ periods: PERIODS, ...settings }),
  regulators: Object.fromEntries(regs.map((r) => [r.id, validateRegulator(r)])),
});

const quiet = { logInfoMessage: jest.fn(), logErrorMessage: jest.fn(), logDevMessage: jest.fn() };

async function harness({ regs = [base()], settings, scenarios = {}, modes = ['home'], config = CONFIG } = {}) {
  const sent = [];
  const notes = [];
  let regFile = fileOf(regs, settings);
  const svc = createAutomationService({
    readScenarios: async () => ({ scenarios }),
    readRegulators: async () => regFile,
    readConfig: async () => config,
    readManifest: async () => null,
    readModes: async () => modes,
    execute: async (args) => {
      sent.push(args.message);
      svc.onCommand({ ...args, result: { ok: true } });
      return { ok: true };
    },
    notify: async (msg) => { notes.push(msg.payload); },
    now: () => clock,
    log: quiet,
  });
  await svc.ensure('d1');
  const take = async () => {
    await svc.idle('d1');
    await new Promise((r) => setImmediate(r));
    return { cmds: sent.splice(0).map((m) => [m.payload.item_name, m.payload.value]), notes: notes.splice(0) };
  };
  const temp = (...vals) => vals.forEach((v, i) => svc.onDevicePost('d1', { type: 'post', request: 'sensors', payload: { room: 'room02', item_name: `dTemp0${i + 1}`, item_value: v } }));
  const manual = (request, payload) => svc.onCommand({ dID: 'd1', message: { type: 'post', request, payload: { room: 'room02', ...payload } }, source: 'app', result: { ok: true } });
  const setRegs = async (list, st) => {
    regFile = fileOf(list, st);
    await svc.onRegulators('d1', regFile);
  };
  const state = (id = 'r1') => svc.snapshot('d1').regulators.find((r) => r.id === id);
  const period = async (sec = 60) => {
    advance(sec);
    svc.tick();
    return take();
  };
  return { svc, take, temp, manual, setRegs, state, period };
}

describe('формат', () => {
  test('по умолчанию: средн., 60 с, deadband 0.3, приоритет 60; settings — зима и три периода', () => {
    const r = validateRegulator(base());
    expect(r).toMatchObject({ kind: 'temperature', priority: 60, periodSec: 60, season: 'object', onNoData: 'hold', mode: 'active' });
    expect(r.measure).toMatchObject({ aggregate: 'avg', staleSec: 1800, minValid: 1 });
    const s = validateSettings({});
    expect(s.season).toBe('winter');
    expect(s.periods.map((p) => p.id)).toEqual(['night', 'morning', 'evening']);
  });

  test('ошибки: нет каналов, minValid, пределы, уставка точкой или числом, сезон auto без датчика', () => {
    expect(() => validateRegulator(base({ heat: null }))).toThrow(/нет каналов/);
    expect(() => validateRegulator(base({ measure: { points: [P('room02', 'dTemp01')], minValid: 2 } }))).toThrow(/minValid/);
    expect(() => validateRegulator(base({ limits: { min: 25, max: 18 } }))).toThrow(/пределы/);
    expect(() => validateRegulator(base({ setpoint: { value: 21, point: P('room02', 'sTemp02') } }))).toThrow(/BAD_REGULATOR|Неверный/);
    expect(() => validateRegulator(base({ heat: { target: { point: P('room02', 'x'), min: 30, max: 20 } } }))).toThrow(/min меньше max/);
    expect(() => validateRegulator(base({ heat: {} }))).toThrow(/Неверный регулятор/);
    expect(() => validateSettings({ season: 'auto' })).toThrow(/датчик улицы/);
    expect(() => validateSettings({ periods: [PERIODS[0], PERIODS[0]] })).toThrow(/повторяется/);
  });
});

describe('расчёт', () => {
  const now = Date.parse('2026-12-21T12:00:00+03:00');
  const v = (value, ageSec = 0) => ({ value, ts: now - ageSec * 1000 });

  test('свёртка датчиков: avg, min, max, median; старые и нечисловые не учитываются', () => {
    const values = { a: v(20), b: v('22'), c: v(30, 3600), d: v(true) };
    expect(REG.aggregate(values, ['a', 'b', 'c', 'd', 'x'], now)).toEqual({ value: 21, used: 2, total: 5 });
    expect(REG.aggregate(values, ['a', 'b'], now, { how: 'min' }).value).toBe(20);
    expect(REG.aggregate({ a: v(1), b: v(5), c: v(2) }, ['a', 'b', 'c'], now, { how: 'median' }).value).toBe(2);
    expect(REG.aggregate(values, ['c'], now).value).toBeNull();
  });

  test('действующая уставка: период суток через полночь, режимы, пределы', () => {
    const reg = { setpointKey: 'sp', limits: { min: 17 }, offsets: { periods: { night: -2, morning: 1 }, modes: { eco: -1.5, guard: -6 } } };
    const st = { periods: PERIODS, tzOffsetMin: 180 };
    const at2 = (hhmm) => Date.parse(`2026-12-21T${hhmm}:00+03:00`);
    const values = { sp: { value: 22 } };
    expect(REG.effectiveSetpoint(reg, values, at2('12:00'), st)).toEqual({ base: 22, value: 22, period: null, parts: [] });
    expect(REG.effectiveSetpoint(reg, values, at2('02:00'), st)).toMatchObject({ value: 20, period: 'night', parts: [{ what: 'Ночь', delta: -2 }] });
    values['mode|eco'] = { value: true };
    expect(REG.effectiveSetpoint(reg, values, at2('07:00'), st).value).toBe(21.5);
    values['mode|guard'] = { value: true };
    expect(REG.effectiveSetpoint(reg, values, at2('02:00'), st).value).toBe(17); // предел min
    expect(REG.effectiveSetpoint({ ...reg, setpointKey: 'none' }, values, now, st)).toBeNull();
  });

  test('сезон «авто» по улице; без данных — межсезонье', () => {
    const st = { season: 'auto', seasonAuto: { heatBelow: 10, coolAbove: 20 }, seasonAutoKey: 'out' };
    expect(REG.seasonOf(st, { out: v(-5) }, now)).toBe('winter');
    expect(REG.seasonOf(st, { out: v(25) }, now)).toBe('summer');
    expect(REG.seasonOf(st, { out: v(15) }, now)).toBe('transition');
    expect(REG.seasonOf(st, {}, now)).toBe('transition');
    expect(REG.seasonOf({ season: 'summer' }, {}, now)).toBe('summer');
    expect(REG.allowedBy('transition')).toEqual({ heat: true, cool: true });
    expect(REG.allowedBy('off')).toEqual({ heat: false, cool: false });
  });

  test('гистерезис: нагрев с sp−db до sp+db, охлаждение зеркально, сезон запрещает', () => {
    const all = { heat: true, cool: true };
    expect(REG.nextDemand('idle', 21.8, 22, 0.3, all)).toBe('idle');
    expect(REG.nextDemand('idle', 21.7, 22, 0.3, all)).toBe('heat');
    expect(REG.nextDemand('heat', 22.2, 22, 0.3, all)).toBe('heat');
    expect(REG.nextDemand('heat', 22.3, 22, 0.3, all)).toBe('idle');
    expect(REG.nextDemand('idle', 22.3, 22, 0.3, all)).toBe('cool');
    expect(REG.nextDemand('cool', 21.8, 22, 0.3, all)).toBe('cool');
    expect(REG.nextDemand('heat', 20, 22, 0.3, { heat: false, cool: true })).toBe('idle');
  });

  test('уставка устройства: follow, shift (как manageTemp), pi; пределы, шаг, maxStep', () => {
    const t = (o) => ({ algorithm: 'follow', min: 5, max: 30, step: 0.5, gain: 1, integralMin: 30, maxStep: 2, ...o });
    expect(REG.targetOutput(t(), { sp: 21.3, measured: 20 })).toBe(21.5);
    expect(REG.targetOutput(t({ algorithm: 'shift' }), { sp: 22, measured: 21, deadband: 0.3, prev: null, mem: {} })).toBe(23);
    expect(REG.targetOutput(t({ algorithm: 'shift' }), { sp: 22, measured: 21.9, deadband: 0.3, prev: 23, mem: {} })).toBe(23); // в зоне — прежнее
    expect(REG.targetOutput(t({ algorithm: 'shift' }), { sp: 22, measured: 16, deadband: 0.3, prev: 22, mem: {} })).toBe(24); // maxStep 2
    expect(REG.targetOutput(t({ algorithm: 'shift', max: 25 }), { sp: 22, measured: 16, deadband: 0.3, prev: null, mem: {} })).toBe(25);
    const mem = {};
    const pi = t({ algorithm: 'pi', step: 0.1, maxStep: 30 });
    const first = REG.targetOutput(pi, { sp: 22, measured: 21, deadband: 0.3, prev: null, dtSec: 0, mem });
    const later = REG.targetOutput(pi, { sp: 22, measured: 21, deadband: 0.3, prev: first, dtSec: 600, mem });
    expect(first).toBe(23);
    expect(later).toBeGreaterThan(first); // интеграл копится
    const cap = { i: 100 };
    REG.targetOutput(pi, { sp: 22, measured: 10, deadband: 0.3, prev: null, dtSec: 600, mem: cap });
    expect(cap.i).toBe(100); // выход в пределе — интеграл не растёт
  });

  test('разбор: запись в датчик — ошибка; два регулятора на одну точку — второй с ошибкой', () => {
    const catalog = { points: {
      'sensors|room02|dTemp01': {}, 'sensors|room02|dTemp02': {}, 'setpoints|room02|sTemp02': { writable: true }, 'system|room02|aHeat02': { writable: true },
    } };
    const c = REG.compile({ regulators: {
      a: validateRegulator(base({ id: 'a' })),
      b: validateRegulator(base({ id: 'b' })),
      c: validateRegulator(base({ id: 'c', heat: { switch: P('room02', 'dTemp01') } })),
    } }, catalog);
    expect(c.list.map((r) => r.id)).toEqual(['a']);
    expect(c.invalid.b[0]).toMatch(/уже управляется регулятором a/);
    expect(c.invalid.c[0]).toMatch(/нельзя записать/);
  });
});

describe('выполнение: нагрев реле', () => {
  test('среднее двух датчиков, гистерезис, команда только при изменении', async () => {
    const h = await harness();
    h.temp(21.4, 21.6); // 21.5 ≤ 21.7
    expect((await h.period()).cmds).toEqual([['aHeat02', true]]);
    expect(h.state()).toMatchObject({ demand: 'heat', measured: 21.5, setpoint: { value: 22 } });
    h.temp(22.1, 22.2);
    expect((await h.period()).cmds).toEqual([]);
    h.temp(22.3, 22.4);
    expect((await h.period()).cmds).toEqual([['aHeat02', false]]);
    expect((await h.period()).cmds).toEqual([]);
  });

  test('датчики — по периоду, уставка пользователя — сразу', async () => {
    const h = await harness();
    h.temp(22, 22);
    await h.period();
    h.temp(21, 21);
    advance(10);
    h.svc.tick();
    expect((await h.take()).cmds).toEqual([]); // период ещё не прошёл
    h.manual('setpoints', { setKey: 'sTemp02', value: 20 });
    expect((await h.take()).cmds).toEqual([]); // 21 при уставке 20 — в зоне
    h.manual('setpoints', { setKey: 'sTemp02', value: 23 });
    expect((await h.take()).cmds).toEqual([['aHeat02', true]]);
  });

  test('период суток и режим «Эко» смещают уставку', async () => {
    const h = await harness({ regs: [base({ offsets: { periods: { night: -2 }, modes: { eco: -1 } } })] });
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([['aHeat02', true]]);
    at('23:00');
    h.temp(21, 21);
    h.svc.tick();
    expect((await h.take()).cmds).toEqual([['aHeat02', false]]); // 21 ≥ 20 + 0.3
    expect(h.state().setpoint).toMatchObject({ base: 22, value: 20, period: 'night' });
    at('06:30');
    h.temp(21, 21);
    h.svc.onModes('d1', ['eco']);
    expect(h.state().setpoint.value).toBe(21);
    expect((await h.take()).cmds).toEqual([]); // 21 > 20.7 — в зоне
  });

  test('нет данных: одно предупреждение; onNoData off — выключить; данные вернулись', async () => {
    const h = await harness({ regs: [base({ onNoData: 'off' })] });
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([['aHeat02', true]]);
    advance(1801);
    h.svc.tick();
    let r = await h.take();
    expect(r.cmds).toEqual([['aHeat02', false]]);
    expect(r.notes).toEqual([expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/нет данных датчиков \(свежих 0 из 2\)/) })]);
    r = await h.period();
    expect(r.notes).toEqual([]);
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([['aHeat02', true]]);
    expect(h.state().noData).toBe(false);
  });

  test('minOnSec держит нагрев', async () => {
    const h = await harness({ regs: [base({ options: { minOnSec: 600 } })] });
    h.temp(21, 21);
    await h.period();
    h.temp(23, 23);
    expect((await h.period()).cmds).toEqual([]);
    advance(540);
    expect((await h.period()).cmds).toEqual([['aHeat02', false]]);
  });

  test('ручная команда в выход: регулятор ждёт manualOverrideSec, затем выставляет снова', async () => {
    const h = await harness({ regs: [base({ options: { manualOverrideSec: 600 } })] });
    h.temp(21, 21);
    await h.period();
    h.manual('system', { item_name: 'aHeat02', value: false });
    expect((await h.period()).cmds).toEqual([]);
    advance(600);
    h.svc.tick();
    expect((await h.take()).cmds).toEqual([['aHeat02', true]]);
  });

  test('режим «Тест»: только журнал', async () => {
    const h = await harness({ regs: [base({ mode: 'test' })] });
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([]);
    expect(h.svc.snapshot('d1').log.map((e) => e.ev)).toContain('тест');
  });
});

describe('выполнение: термостат и кондиционер', () => {
  test('термостат (shift, как manageTemp): уставка устройства по отклонению комнаты, без вкл/выкл', async () => {
    const trv = base({ heat: { target: { point: P('room02', 'sCurSetpoint02'), algorithm: 'shift', min: 16, max: 28, step: 0.5, maxStep: 3 } } });
    const h = await harness({ regs: [trv] });
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([['sCurSetpoint02', 23]]);
    h.temp(21.9, 21.9);
    expect((await h.period()).cmds).toEqual([]); // в пределах deadband — без команды
    h.temp(23, 23);
    expect((await h.period()).cmds).toEqual([['sCurSetpoint02', 21]]);
  });

  test('лето: нагрев выключен, кондиционер — режим, питание и уставка', async () => {
    const reg = base({
      heat: { switch: P('room02', 'aHeat02') },
      cool: { switch: P('room02', 'aAc02'), target: { point: P('room02', 'sAcTemp02'), min: 16, max: 30, step: 1 }, mode: { point: P('room02', 'aAcMode02'), value: 'cool' } },
    });
    const h = await harness({ regs: [reg], settings: { season: 'summer' } });
    h.temp(25, 25);
    expect((await h.period()).cmds).toEqual([['aHeat02', false], ['aAc02', true], ['aAcMode02', 'cool'], ['sAcTemp02', 22]]);
    expect(h.state()).toMatchObject({ demand: 'cool', season: 'summer' });
    h.temp(21.6, 21.6);
    expect((await h.period()).cmds).toEqual([['aAc02', false]]);
  });

  test('сезон «авто» по улице: смена сезона переключает канал сразу', async () => {
    const reg = base({ cool: { switch: P('room02', 'aAc02') } });
    const h = await harness({ regs: [reg], settings: { season: 'auto', seasonAuto: { point: P('room02', 'dTempOut'), heatBelow: 10, coolAbove: 20 } } });
    const out = (v) => h.svc.onDevicePost('d1', { type: 'post', request: 'sensors', payload: { room: 'room02', item_name: 'dTempOut', item_value: v } });
    out(-3);
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([['aHeat02', true], ['aAc02', false]]);
    out(25);
    expect((await h.take()).cmds).toEqual([['aHeat02', false]]);
    expect(h.state().season).toBe('summer');
  });
});

describe('вместе со сценариями', () => {
  const protect = {
    title: 'Защита', priority: 90,
    when: { point: P('room02', 'dTemp01'), op: 'gt', value: 30 },
    then: [{ set: P('room02', 'aHeat02'), value: false }],
    options: { manualOverrideSec: 0 },
  };

  test('защита старшего приоритета держит выход; отпустила — регулятор выставляет снова', async () => {
    const h = await harness({ scenarios: { protect } });
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([['aHeat02', true]]);
    h.temp(31, 21); // среднее 26 — регулятор выключил бы и сам, но выход держит защита
    let r = await h.take();
    expect(r.cmds).toEqual([['aHeat02', false]]);
    expect(h.svc.snapshot('d1').claims['system|room02|aHeat02']).toMatchObject({ by: 'protect', kind: 'scenario' });
    h.temp(31, 5); // 18 — регулятору нужен нагрев, но защита активна
    expect((await h.period()).cmds).toEqual([]);
    h.temp(20, 20);
    r = await h.take();
    expect(r.cmds).toEqual([]); // защита отпустила (else нет) — точку выставит регулятор на шаге
    expect((await h.period()).cmds).toEqual([['aHeat02', true]]);
  });

  test('регулятор выключен — его точки отпущены, сценарий младшего приоритета применяет своё', async () => {
    const lamp = {
      title: 'Ночью без обогрева', priority: 40,
      when: { time: { from: '00:00', to: '23:59' } },
      then: [{ set: P('room02', 'aHeat02'), value: false }],
    };
    const h = await harness({ scenarios: { lamp } });
    expect((await h.take()).cmds).toEqual([['aHeat02', false]]); // сценарий при старте
    h.temp(21, 21);
    expect((await h.period()).cmds).toEqual([['aHeat02', true]]); // регулятор (60) старше сценария (40)
    await h.setRegs([base({ enabled: false })]);
    expect((await h.take()).cmds).toEqual([['aHeat02', false]]);
  });
});

describe('влажность', () => {
  test('вытяжка: зимой объекта, сезон регулятора «межсезонье» — включается выше уставки; журнал «осушение»; описание', async () => {
    const reg = base({
      kind: 'humidity', measure: { points: [P('room02', 'dTemp01')] }, setpoint: { value: 60 }, deadband: 5,
      season: 'transition', heat: undefined, cool: { switch: P('room02', 'aAc02') },
    });
    const h = await harness({ regs: [reg] });
    h.temp(70);
    advance(61);
    expect((await h.period()).cmds).toEqual([['aAc02', true]]);
    expect(h.svc.snapshot('d1').log.map((e) => e.ev)).toContain('осушение');
    expect(REG.describeState(h.state())).toEqual({ line: '70 % → 60 · осушение', problem: false });
    h.temp(54);
    expect((await h.period()).cmds).toEqual([['aAc02', false]]);
    expect(REG.describeState({ ...h.state(), demand: 'heat' }).line).toBe('54 % → 60 · увлажнение');
  });
});
