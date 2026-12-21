'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStatisticsStore, pickResolution } = require('../../services/statisticsStore.js');

const RET = { rawDays: 30, m5Days: 365, h1Days: 1825, eventsDays: 365 };
const T0 = 1_800_000_000; // секунды, кратно часу
let dir;
let store;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stat-'));
  store = createStatisticsStore({ dir });
});

afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('statisticsStore', () => {
  test('запись, свёртки и чтение сырых значений', () => {
    const samples = [];
    for (let i = 0; i < 12; i++) samples.push(['room1|dTemp01', T0 + i * 60, 20 + i]);
    store.write('obj1', { samples, meta: { 'room1|dTemp01': { kind: 'param', title: 'Спальня: Температура', unit: '°C' } } }, T0);
    expect(fs.existsSync(path.join(dir, 'obj1.sqlite'))).toBe(true);

    const raw = store.query('obj1', { keys: ['room1|dTemp01'], from: T0, to: T0 + 3600, points: 1000 }, T0 + 3600, RET);
    expect(raw.resolution).toBe('raw');
    expect(raw.series[0]).toMatchObject({ title: 'Спальня: Температура', unit: '°C', kind: 'param' });
    expect(raw.series[0].points).toHaveLength(12);
    expect(raw.series[0].points[0]).toEqual([T0, 20, 20, 20]);

    // 5 минут: 0..4 → 20..24, 5..9 → 25..29, 10..11 → 30..31
    const m5 = store.query('obj1', { keys: ['room1|dTemp01'], from: T0, to: T0 + 3600, resolution: '5m' }, T0 + 3600, RET);
    expect(m5.series[0].points).toEqual([[T0, 22, 20, 24], [T0 + 300, 27, 25, 29], [T0 + 600, 30.5, 30, 31]]);
    const h1 = store.query('obj1', { keys: ['room1|dTemp01'], from: T0, to: T0 + 3600, resolution: '1h' }, T0 + 3600, RET);
    expect(h1.series[0].points).toEqual([[T0, 25.5, 20, 31]]);
  });

  test('повтор той же секунды заменяет значение и не задваивает свёртку', () => {
    store.write('obj1', { samples: [['k|a', T0, 10]] }, T0);
    store.write('obj1', { samples: [['k|a', T0, 12]] }, T0);
    const r = store.query('obj1', { keys: ['k|a'], from: T0, to: T0 + 300, resolution: '5m' }, T0, RET);
    expect(r.series[0].points).toEqual([[T0, 10, 10, 10]]);
    const raw = store.query('obj1', { keys: ['k|a'], from: T0, to: T0 + 300, resolution: 'raw' }, T0, RET);
    expect(raw.series[0].points[0][1]).toBe(12);
  });

  test('прореживание до points', () => {
    const samples = [];
    for (let i = 0; i < 1440; i++) samples.push(['k|a', T0 + i * 60, i % 10]);
    store.write('obj1', { samples }, T0);
    const r = store.query('obj1', { keys: ['k|a'], from: T0, to: T0 + 86400, points: 100 }, T0 + 86400, RET);
    expect(r.series[0].points.length).toBeLessThanOrEqual(100);
    expect(r.series[0].points[0][2]).toBe(0);
    expect(r.series[0].points[0][3]).toBe(9);
  });

  test('выбор разрешения по периоду и срокам хранения', () => {
    const now = T0 + 400 * 86400;
    expect(pickResolution(now - 86400, now, now, RET)).toBe('raw');
    expect(pickResolution(now - 7 * 86400, now, now, RET)).toBe('5m');
    expect(pickResolution(now - 365 * 86400, now, now, RET)).toBe('1h');
    // сутки 40 дней назад: сырых уже нет — 5 минут
    expect(pickResolution(now - 41 * 86400, now - 40 * 86400, now, RET)).toBe('5m');
  });

  test('события: фильтр по типу, новые первыми', () => {
    store.write('obj1', { events: [
      { ts: T0, type: 'mode', title: 'Режимы', value: 'home' },
      { ts: T0 + 10, type: 'notification', ref: 'n1', title: 'Протечка', value: 'ON', text: 'есть протечка' },
      { ts: T0 + 20, type: 'scenario', ref: 'sc1', title: 'Свет', value: 'сработал' },
    ] }, T0);
    const all = store.events('obj1', { from: T0, to: T0 + 100 });
    expect(all.map((e) => e.type)).toEqual(['scenario', 'notification', 'mode']);
    const only = store.events('obj1', { from: T0, to: T0 + 100, types: ['notification'] });
    expect(only).toEqual([{ ts: T0 + 10, type: 'notification', source: null, ref: 'n1', title: 'Протечка', value: 'ON', text: 'есть протечка' }]);
  });

  test('нет файла — пустой ответ без создания файла', () => {
    expect(store.query('none', { keys: ['k|a'], from: T0, to: T0 + 10 }, T0, RET).series[0].points).toEqual([]);
    expect(store.events('none', { from: T0, to: T0 + 10 })).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'none.sqlite'))).toBe(false);
    expect(() => store.query('../x', { keys: ['a'], from: 0, to: 1 }, T0, RET)).toThrow('Недопустимый dID');
  });

  test('удаление по сроку хранения', () => {
    const now = T0 + 40 * 86400;
    store.write('obj1', {
      samples: [['k|a', T0, 1], ['k|a', now - 3600, 2]],
      events: [{ ts: T0, type: 'mode' }, { ts: now - 10, type: 'mode' }],
    }, T0);
    const r = store.prune('obj1', now, { ...RET, eventsDays: 30 });
    expect(r).toMatchObject({ samples: 1, rollup_5m: 0, rollup_1h: 0, events: 1 });
    const info = store.info('obj1');
    expect(info.series[0]).toMatchObject({ key: 'k|a', count: 1 });
    expect(info.events).toBe(1);
  });

  test('ограничение размера удаляет старейшие сутки сырых значений', () => {
    const samples = [];
    for (let d = 0; d < 5; d++) for (let i = 0; i < 2000; i++) samples.push([`k|s${i % 5}`, T0 + d * 86400 + i * 30, i]);
    store.write('obj1', { samples }, T0);
    const before = store.info('obj1').series.reduce((s, x) => s + x.count, 0);
    const removed = store.trim('obj1', 64 * 1024);
    expect(removed).toBeGreaterThan(0);
    const after = store.info('obj1').series.reduce((s, x) => s + x.count, 0);
    expect(after).toBeLessThan(before);
    expect(store.listDIDs()).toEqual(['obj1']);
  });
});
