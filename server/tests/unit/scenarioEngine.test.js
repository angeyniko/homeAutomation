// Ядро сценариев на сервере (services/scenarioEngine.js). Случаи перенесены из тестов движка
// Node-RED (nodeRed/tests/scenario.test.js): разбор и вычисление должны совпадать.
'use strict';

const fs = require('fs');
const path = require('path');
const SCN = require('../../services/scenarioEngine');

// Каталог сервера (scenarioCatalog.js): writable вместо set из devices.json
const nr = {
  points: {
    'sensors|room01|dTemp01': { item_name: 'dTemp01' },
    'sensors|room01|dHum01': { item_name: 'dHum01' },
    'sensors|room01|aLamp01': { item_name: 'aLamp01' },
    'setpoints|room01|sLamp01': { item_name: 'sLamp01', writable: true },
    'setpoints|room02|sTemp02': { item_name: 'sTemp02', writable: true },
    'sensors|room02|dTemp02': { item_name: 'dTemp02' },
  },
};
const T = (room, item) => ({ room, item });
const SET_LAMP = [{ set: T('room01', 'sLamp01'), value: true }];

function one(def) {
  return SCN.compileScenario('s1', { then: SET_LAMP, ...def }, nr, SCN.DEFAULTS);
}

// Время: МСК (UTC+3) по умолчанию. 2026-11-27 — пятница.
const msk = (hhmm, date = '2026-11-27') => Date.parse(`${date}T${hhmm}:00+03:00`);

function evalAt(def, values, now = msk('12:00'), mem = {}) {
  const r = one(def);
  if (!r.ok) throw new Error(r.errors.join('; '));
  const vals = {};
  for (const [k, v] of Object.entries(values)) vals[k] = { value: v, ts: now };
  return SCN.evaluate(r.sc.when, { values: vals, now, tzOffsetMin: 180, startedAt: now, mem });
}

describe('разбор сценария', () => {
  test('ссылки на точки: поиск по request, виртуальная уставка, запись только в точку с set', () => {
    const r = one({
      when: { all: [
        { point: T('room01', 'dTemp01'), op: 'gt', value: 20 },
        { point: T('room09', 'sNight'), op: 'eq', value: true },
      ] },
      else: [{ set: T('room02', 'sTemp02'), valueFrom: { room: 'room01', item: 'dTemp01', offset: 1 } }],
    });
    expect(r.ok).toBe(true);
    expect(r.sc.refs).toEqual(['sensors|room01|dTemp01', 'setpoints|room09|sNight']);
    expect(r.sc.targets).toEqual(['setpoints|room01|sLamp01', 'setpoints|room02|sTemp02']);
    expect(r.sc.else[0]).toMatchObject({ k: 'set', refKey: 'sensors|room01|dTemp01', offset: 1 });
  });

  test('ошибки собираются, сценарий не создаётся', () => {
    const r = SCN.compileScenario('bad id!', {
      priority: 200,
      when: { all: [
        { point: T('room01', 'dNone'), op: 'gt', value: 1 },
        { point: T('room01', 'dTemp01'), op: 'between', value: 5 },
        { point: T('room01', 'dTemp01'), op: 'eq', value: 1, hysteresis: 1 },
        { time: { from: '25:00', to: '06:00' } },
        { days: [0, 8] },
        { dates: { from: '2026-12-01', to: '01-10' } },
        { foo: 1 },
      ] },
      then: [{ set: T('room01', 'dTemp01'), value: 1 }, { notify: '' }, { run: 1 }],
      options: { repeatSec: 5, minOnSec: -1 },
    }, nr, SCN.DEFAULTS);
    expect(r.ok).toBe(false);
    expect(r.errors).toHaveLength(14);
  });

  test('ограничения: вложенность и число условий', () => {
    let deep = { point: T('room01', 'dTemp01'), op: 'gt', value: 1 };
    for (let i = 0; i < 7; i++) deep = { not: deep };
    expect(one({ when: deep }).errors.join()).toMatch(/вложенность/);
    const many = Array.from({ length: 20 }, () => ({ any: [{ time: { from: '01:00', to: '02:00' } }, { days: [1] }] }));
    expect(one({ when: { all: many } }).errors.join()).toMatch(/условий больше 50/);
  });

  test('без действий и без when — ошибка; параметры по умолчанию', () => {
    expect(one({ then: [] , when: { days: [1] } }).errors).toContain('нет действий (then / else)');
    expect(one({}).errors).toContain('нет условия when');
    const { sc } = one({ when: { days: [1] } });
    expect(sc).toMatchObject({ enabled: true, mode: 'active', priority: 50 });
    expect(sc.opt).toEqual({ onUnknown: 'keep', onStart: 'apply', minOnSec: 0, minOffSec: 0, repeatSec: 0, overrideSec: 3600 });
  });

  test('файл: настройки, объект или массив, ошибочные отдельно, порядок по приоритету', () => {
    const c = SCN.compile({
      settings: { tzOffsetMin: 120, manualOverrideSec: 0, maxCommandsPerMin: 1000 },
      scenarios: {
        low: { priority: 10, when: { days: [1] }, then: SET_LAMP },
        high: { priority: 90, when: { days: [1] }, then: SET_LAMP },
        broken: { when: { days: [9] }, then: SET_LAMP },
      },
    }, nr);
    expect(c.settings).toEqual({ tzOffsetMin: 120, manualOverrideSec: 0, maxCommandsPerMin: 6 });
    expect(c.list.map((x) => x.id)).toEqual(['high', 'low']);
    expect(Object.keys(c.invalid)).toEqual(['broken']);
    expect(c.list[0].opt.overrideSec).toBe(0);
    const arr = SCN.compile({ scenarios: [{ id: 'a', when: { days: [1] }, then: SET_LAMP }, { id: 'a', when: { days: [1] }, then: SET_LAMP }] }, nr);
    expect(arr.list).toHaveLength(1);
    expect(arr.invalid.a).toEqual(['повтор id']);
    const proto = SCN.compile({ scenarios: { constructor: { when: { days: [1] }, then: SET_LAMP } } }, nr);
    expect(proto.invalid.constructor).toEqual(['id — зарезервированное имя']);
  });
});

describe('вычисление условий', () => {
  const temp = (op, value, extra = {}) => ({ point: T('room01', 'dTemp01'), op, value, ...extra });

  test('сравнения чисел, логических значений и строк', () => {
    const K = 'sensors|room01|dTemp01';
    expect(evalAt({ when: temp('gt', 20) }, { [K]: 21 })).toBe(true);
    expect(evalAt({ when: temp('lte', 21) }, { [K]: 21 })).toBe(true);
    expect(evalAt({ when: temp('between', 18, { value2: 22 }) }, { [K]: 22 })).toBe(true);
    expect(evalAt({ when: temp('outside', 18, { value2: 22 }) }, { [K]: 17.9 })).toBe(true);
    const lamp = { point: T('room01', 'aLamp01'), op: 'eq', value: true };
    expect(evalAt({ when: lamp }, { 'sensors|room01|aLamp01': true })).toBe(true);
    expect(evalAt({ when: { ...lamp, op: 'ne' } }, { 'sensors|room01|aLamp01': false })).toBe(true);
    expect(evalAt({ when: { ...lamp, value: 'auto' } }, { 'sensors|room01|aLamp01': 'auto' })).toBe(true);
    expect(evalAt({ when: temp('gt', 'x') }, { [K]: 5 })).toBeNull();
  });

  test('трёхзначная логика: нет данных — неизвестно, НЕ от неизвестного — неизвестно', () => {
    const K = 'sensors|room01|dTemp01';
    const known = { days: [5] }; // пятница — истина
    expect(evalAt({ when: temp('gt', 20) }, {})).toBeNull();
    expect(evalAt({ when: { not: temp('gt', 20) } }, {})).toBeNull();
    expect(evalAt({ when: { all: [known, temp('gt', 20)] } }, {})).toBeNull();
    expect(evalAt({ when: { all: [{ days: [1] }, temp('gt', 20)] } }, {})).toBe(false); // ложь решает И
    expect(evalAt({ when: { any: [known, temp('gt', 20)] } }, {})).toBe(true);           // истина решает ИЛИ
    expect(evalAt({ when: { any: [{ days: [1] }, temp('gt', 20)] } }, {})).toBeNull();
    expect(evalAt({ when: { all: [known, { not: temp('gt', 20) }] } }, { [K]: 19 })).toBe(true); // И-НЕ
  });

  test('значение другой точки + offset (valueFrom)', () => {
    const def = { when: { point: T('room02', 'dTemp02'), op: 'lt', valueFrom: { room: 'room02', item: 'sTemp02', offset: -0.5 } } };
    expect(evalAt(def, { 'sensors|room02|dTemp02': 20.4, 'setpoints|room02|sTemp02': 21 })).toBe(true);
    expect(evalAt(def, { 'sensors|room02|dTemp02': 20.6, 'setpoints|room02|sTemp02': 21 })).toBe(false);
    expect(evalAt(def, { 'sensors|room02|dTemp02': 20 })).toBeNull();
  });

  test('гистерезис: включилось при > 25, держится до ≤ 24', () => {
    const r = one({ when: temp('gt', 25, { hysteresis: 1 }) });
    const mem = {};
    const at = (v) => SCN.evaluate(r.sc.when, { values: { 'sensors|room01|dTemp01': { value: v, ts: 0 } }, now: 0, tzOffsetMin: 180, startedAt: 0, mem });
    expect([at(24.5), at(25.5), at(24.5), at(24.1), at(24), at(24.5), at(25.1)]).toEqual([false, true, true, true, false, false, true]);
  });

  test('forSec: истина только после N секунд подряд, сброс при лжи', () => {
    const r = one({ when: temp('gt', 25, { forSec: 30 }) });
    const mem = {};
    const at = (v, t) => SCN.evaluate(r.sc.when, { values: { 'sensors|room01|dTemp01': { value: v, ts: t } }, now: t, tzOffsetMin: 180, startedAt: 0, mem });
    expect([at(26, 0), at(26, 29000), at(26, 30000), at(20, 31000), at(26, 32000), at(26, 61000)])
      .toEqual([false, false, true, false, false, false]);
    expect(at(26, 62000)).toBe(true);
  });

  test('время суток, через полночь, дни недели, даты и сезон', () => {
    const night = { when: { time: { from: '23:00', to: '06:00' } } };
    expect(evalAt(night, {}, msk('23:00'))).toBe(true);
    expect(evalAt(night, {}, msk('05:59'))).toBe(true);
    expect(evalAt(night, {}, msk('06:00'))).toBe(false);
    expect(evalAt({ when: { time: { from: '08:00', to: '09:00' } } }, {}, msk('08:30'))).toBe(true);
    // 23:30 МСК пятницы = 20:30 UTC: день недели по местному времени
    expect(evalAt({ when: { days: [5] } }, {}, msk('23:30'))).toBe(true);
    expect(evalAt({ when: { days: [6, 7] } }, {}, msk('00:10', '2026-11-28'))).toBe(true);
    const vac = { when: { dates: { from: '2026-12-30', to: '2027-01-08' } } };
    expect(evalAt(vac, {}, msk('12:00', '2027-01-08'))).toBe(true);
    expect(evalAt(vac, {}, msk('12:00', '2027-01-09'))).toBe(false);
    const winter = { when: { dates: { from: '11-01', to: '03-31' } } }; // каждый год, через Новый год
    expect(evalAt(winter, {}, msk('12:00', '2027-02-10'))).toBe(true);
    expect(evalAt(winter, {}, msk('12:00', '2027-06-10'))).toBe(false);
  });

  test('stale: нет данных дольше sec (с момента старта, если данных не было)', () => {
    const r = one({ when: { point: T('room01', 'dTemp01'), op: 'stale', sec: 60 } });
    const ctx = (values, now) => ({ values, now, tzOffsetMin: 180, startedAt: 0, mem: {} });
    expect(SCN.evaluate(r.sc.when, ctx({}, 60000))).toBe(false);
    expect(SCN.evaluate(r.sc.when, ctx({}, 60001))).toBe(true);
    expect(SCN.evaluate(r.sc.when, ctx({ 'sensors|room01|dTemp01': { value: 1, ts: 100000 } }, 150000))).toBe(false);
  });

  test('значение действия: литерал, значение точки + offset, неизвестно', () => {
    expect(SCN.actionValue({ value: 5 }, {})).toBe(5);
    expect(SCN.actionValue({ refKey: 'k', offset: 1 }, { k: { value: 20 } })).toBe(21);
    expect(SCN.actionValue({ refKey: 'k', offset: 0 }, { k: { value: true } })).toBe(true);
    expect(SCN.actionValue({ refKey: 'k', offset: 0 }, {})).toBeUndefined();
  });
});

test('пример scenarios.example.json разбирается без ошибок на devices.example.json', () => {
  const dir = path.join(__dirname, '../../../nodeRed');
  const example = JSON.parse(fs.readFileSync(path.join(dir, 'scenarios.example.json'), 'utf8'));
  const devices = JSON.parse(fs.readFileSync(path.join(dir, 'devices.example.json'), 'utf8'));
  // точки примера устройств в том виде, как их присылает описание устройств (writable — есть set)
  const points = {};
  for (const d of devices.devices) {
    for (const p of d.points) {
      points[`${p.request || 'sensors'}|${p.room || d.room}|${p.item_name}`] = { item_name: p.item_name, writable: Boolean(p.set) };
    }
  }
  const c = SCN.compile(example, { points });
  expect(c.invalid).toEqual({});
  expect(c.list).toHaveLength(5);
});
