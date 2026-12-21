'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStatisticsService, toNumber, settingsFromEnv } = require('../../services/statisticsService.js');
const { createStatisticsStore } = require('../../services/statisticsStore.js');
const bus = require('../../services/eventBus.js');

const log = { logInfoMessage: jest.fn(), logErrorMessage: jest.fn(), logDevMessage: jest.fn() };
const T0 = Date.UTC(2027, 0, 10, 10, 0, 0);
const MIN = 60000;

let dir;
let clock;
let files;
let snapshot;
let broadcasts;

const objectConfig = {
  room1: {
    title: 'Спальня',
    sensors: { dTemp01: { value: 21 }, dMove01: { value: false, type: 'bool' } },
    setpoints: { sTemp01: { value: 22 } },
  },
};

function make(extra = {}) {
  const settings = { flushSec: 180, retention: { rawDays: 30, m5Days: 365, h1Days: 1825, eventsDays: 365 }, maxMB: 0, dir };
  return createStatisticsService({
    settings,
    store: createStatisticsStore({ dir }),
    readStatConfig: async (dID) => files[dID] ?? null,
    writeStatConfig: async (dID, data) => { files[dID] = JSON.parse(JSON.stringify(data)); },
    readConfig: async () => objectConfig,
    readManifest: async () => null,
    automationSnapshot: () => snapshot,
    broadcast: (dID, payload) => broadcasts.push({ dID, payload }),
    now: () => clock,
    log,
    ...extra,
  });
}

const post = (room, item, value, request = 'sensors') => ({ type: 'post', request, payload: { room, item_name: item, item_value: value } });

async function points(svc, key, from = T0, to = clock) {
  const r = await svc.query('obj', { series: [key], from: Math.floor(from / 1000), to: Math.floor(to / 1000), resolution: 'raw' });
  return r.series[0].points.map(([ts, v]) => [ts * 1000 - T0, v]);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-'));
  clock = T0;
  files = {};
  snapshot = null;
  broadcasts = [];
  bus.clear();
});

afterEach(() => {
  bus.clear();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('statisticsService', () => {
  test('настройки из env: выключена по умолчанию, пределы', () => {
    const s = settingsFromEnv({ DATA_DIR: '/data', STATISTICS_FLUSH_SEC: '5', STATISTICS_RAW_DAYS: '7' });
    expect(s).toMatchObject({ enabled: false, dir: path.join('/data', 'statistics'), flushSec: 15, maxMB: 500 });
    expect(s.retention).toEqual({ rawDays: 7, m5Days: 365, h1Days: 1825, eventsDays: 365 });
    expect(settingsFromEnv({ STATISTICS_ENABLED: 'true', STATISTICS_DIR: '/x' })).toMatchObject({ enabled: true, dir: '/x' });
  });

  test('toNumber', () => {
    expect([toNumber(1.5), toNumber('2'), toNumber(true), toNumber('OFF'), toNumber('abc'), toNumber(null)]).toEqual([1.5, 2, 1, 0, null, null]);
  });

  test('«при изменении»: порог и heartbeat', async () => {
    files.obj = { version: 2, params: { 'room1|dTemp01': { room: 'room1', item: 'dTemp01', mode: 'change', threshold: 0.5, heartbeatMin: 10 } } };
    const svc = make();
    svc.start();
    await svc.ensure('obj');
    svc.onDevicePost('obj', post('room1', 'dTemp01', 21));
    clock += MIN;
    svc.onDevicePost('obj', post('room1', 'dTemp01', 21.3)); // меньше порога
    clock += MIN;
    svc.onDevicePost('obj', post('room1', 'dTemp01', '21.6'));
    clock += 11 * MIN;
    svc.tick(); // heartbeat: прошло 11 минут без записи
    expect(await points(svc, 'room1|dTemp01')).toEqual([[0, 21], [2 * MIN, 21.6], [13 * MIN, 21.6]]);
    svc.stop();
  });

  test('«раз в N минут»: среднее за интервал, пустой интервал — последнее значение', async () => {
    files.obj = { version: 2, params: { 'room1|dTemp01': { room: 'room1', item: 'dTemp01', mode: 'interval', intervalMin: 5, agg: 'avg' } } };
    const svc = make();
    svc.start();
    await svc.ensure('obj');
    svc.onDevicePost('obj', post('room1', 'dTemp01', 20));
    clock += MIN;
    svc.onDevicePost('obj', post('room1', 'dTemp01', 22));
    clock = T0 + 5 * MIN;
    svc.tick(); // закрыт интервал 0..5
    clock = T0 + 10 * MIN;
    svc.tick(); // интервал 5..10 без значений — последнее (22)
    expect(await points(svc, 'room1|dTemp01')).toEqual([[0, 21], [5 * MIN, 22]]);
    svc.stop();
  });

  test('условие в формате сценариев: пишется, только пока выполняется', async () => {
    files.obj = {
      version: 2,
      params: {
        'room1|dTemp01': {
          room: 'room1', item: 'dTemp01', mode: 'change', threshold: 0, heartbeatMin: 0,
          condition: { point: { room: 'room1', item: 'dMove01' }, op: 'eq', value: true },
        },
      },
    };
    const svc = make();
    svc.start();
    await svc.ensure('obj');
    svc.onDevicePost('obj', post('room1', 'dTemp01', 20));
    clock += MIN;
    svc.onDevicePost('obj', post('room1', 'dMove01', true));
    svc.onDevicePost('obj', post('room1', 'dTemp01', 21));
    expect(await points(svc, 'room1|dTemp01')).toEqual([[MIN, 21]]);
    svc.stop();
  });

  test('уставка из команды приложения и событие ручной команды', async () => {
    files.obj = { version: 2, params: { 'room1|sTemp01': { room: 'room1', item: 'sTemp01', request: 'setpoints', threshold: 0, heartbeatMin: 0 } } };
    const svc = make();
    svc.start();
    await svc.ensure('obj');
    svc.onCommand({ dID: 'obj', source: 'app', result: { ok: true }, message: { request: 'setpoints', payload: { room: 'room1', setKey: 'sTemp01', value: 23 } } });
    svc.onCommand({ dID: 'obj', source: 'automation', result: { ok: true }, message: { request: 'setpoints', payload: { room: 'room1', setKey: 'sTemp01', value: 24 } } });
    svc.onCommand({ dID: 'obj', source: 'app', result: { ok: false }, message: { request: 'setpoints', payload: { room: 'room1', setKey: 'sTemp01', value: 30 } } });
    expect((await points(svc, 'room1|sTemp01')).map((p) => p[1])).toEqual([24]); // та же секунда — последнее
    const ev = await svc.events('obj', {});
    expect(ev.events).toEqual([expect.objectContaining({ type: 'command', source: 'app', ref: 'room1|sTemp01', value: '23', title: expect.stringContaining('Спальня') })]);
    svc.stop();
  });

  test('события шины: автоматика, уведомления, режимы; выключенный тип не пишется', async () => {
    files.obj = { version: 2, events: { modes: false } };
    snapshot = { scenarios: [{ id: 'sc1', title: 'Свет в коридоре' }], regulators: [{ id: 'bed', title: 'Спальня' }] };
    const svc = make();
    svc.start({ bus });
    await svc.ensure('obj');
    bus.emit('automation', { dID: 'obj', id: 'sc1', ev: 'сработал', text: 'then', important: true, kind: 'scenario' });
    bus.emit('automation', { dID: 'obj', id: 'sc1', ev: 'пропуск', text: '', important: true, kind: 'scenario' });
    bus.emit('automation', { dID: 'obj', id: 'bed', ev: 'нагрев', text: 'измерено 20', important: true, kind: 'regulator' });
    bus.emit('notification', { dID: 'obj', payload: { id: 'n1', status: 'ON', roomTitle: 'Кухня', title: 'Протечка', text: 'есть' } });
    bus.emit('modes', { dID: 'obj', active: ['away'], text: 'Никого нет' });
    svc.onConnection('obj', false);
    const { events } = await svc.events('obj', {});
    expect(events.map((e) => [e.type, e.title, e.value])).toEqual(expect.arrayContaining([
      ['scenario', 'Свет в коридоре', 'сработал'],
      ['regulator', 'Спальня', 'нагрев'],
      ['notification', 'Кухня: Протечка', 'ON'],
      ['connection', 'Node-RED', 'down'],
    ]));
    expect(events).toHaveLength(4);
    svc.stop();
    bus.emit('modes', { dID: 'obj', active: ['home'] }); // после остановки подписок нет
  });

  test('работа регулятора раз в минуту', async () => {
    files.obj = { version: 2, regulators: { bed: { enabled: true } } };
    snapshot = { regulators: [{ id: 'bed', title: 'Спальня', enabled: true, measured: 20.5, setpoint: { value: 22 }, demand: 'heat' }] };
    const svc = make();
    svc.start();
    await svc.ensure('obj');
    svc.tick();
    clock += 30000;
    svc.tick(); // меньше минуты — не пишется
    clock += 31000;
    snapshot.regulators[0].demand = 'idle';
    svc.tick();
    const r = await svc.query('obj', { series: ['reg|bed|measured', 'reg|bed|setpoint', 'reg|bed|demand'], period: 'day', resolution: 'raw' });
    expect(r.series.map((s) => s.points.map((p) => p[1]))).toEqual([[20.5, 20.5], [22, 22], [1, 0]]);
    expect(r.series[0].title).toBe('Спальня: измерено');
    svc.stop();
  });

  test('правка из приложения: запись файла, рассылка, проверка условия', async () => {
    const svc = make();
    svc.start();
    const res = await svc.applyChange('obj', 'param', { room: 'room1', item: 'dTemp01', mode: 'change', threshold: 1 }, { username: 'u' });
    expect(res.id).toBe('room1|dTemp01');
    expect(files.obj.params['room1|dTemp01'].threshold).toBe(1);
    expect(broadcasts).toHaveLength(1);
    await expect(svc.applyChange('obj', 'param', { room: 'room1', item: 'dTemp01', condition: { point: { room: 'nope', item: 'dX' }, op: 'gt', value: 1 } }))
      .rejects.toThrow('Условие');
    expect((await svc.getConfig('obj')).settings).toMatchObject({ flushSec: 180 });
    svc.onDevicePost('obj', post('room1', 'dTemp01', 25));
    expect((await points(svc, 'room1|dTemp01')).length).toBe(1);
    svc.stop();
  });

  test('сброс на диск раз в период; остановка записывает остаток', async () => {
    files.obj = { version: 2, params: { 'room1|dTemp01': { room: 'room1', item: 'dTemp01', threshold: 0 } } };
    const svc = make();
    svc.start();
    await svc.ensure('obj');
    svc.onDevicePost('obj', post('room1', 'dTemp01', 20));
    expect(fs.existsSync(path.join(dir, 'obj.sqlite'))).toBe(false); // ещё в памяти
    expect(svc.flush()).toMatchObject({ samples: 1 });
    clock += 1000;
    svc.onDevicePost('obj', post('room1', 'dTemp01', 21));
    expect(svc.stop()).toMatchObject({ samples: 1 });
    const store = createStatisticsStore({ dir });
    expect(store.info('obj').series[0]).toMatchObject({ key: 'room1|dTemp01', count: 2, title: 'Спальня: Температура', unit: '°C' });
    store.close();
  });

  test('запрос без параметров — ошибка', async () => {
    const svc = make();
    await expect(svc.query('obj', {})).rejects.toThrow('Не выбраны');
  });
});
