// Автоматика на сервере (services/automationService.js + scenarioRunner.js): сценарии выполняет
// сервер. Случаи перенесены из тестов движка Node-RED (nodeRed/tests/scenarioEngine.test.js):
// поведение должно совпадать.
'use strict';

const { createAutomationService, engineFromEnv } = require('../../services/automationService');
const { buildCatalog, initialValues, parseRuDate } = require('../../services/scenarioCatalog');

const CONFIG = {
  room01: {
    title: 'Гостиная',
    sensors: { dTemp01: { value: 21 }, dHum01: { value: 40 } },
    setpoints: { sLamp01: { value: false, type: 'bool' } },
  },
  room02: {
    title: 'Котельная',
    sensors: { dTemp02: { value: 20 }, dPower01: { value: 100 } },
    system: { aPump01: { value: false, type: 'bool' } },
    setpoints: { sTemp02: { value: 21 } },
  },
};
const MANIFEST = {
  devices: [
    { id: 'relay_lamp', points: [{ request: 'setpoints', room: 'room01', item_name: 'sLamp01', type: 'bool', writable: true }] },
    { id: 'pump', points: [{ request: 'system', room: 'room02', item_name: 'aPump01', type: 'bool', writable: true }] },
    { id: 'th', points: [{ request: 'sensors', room: 'room01', item_name: 'dTemp01', type: 'num', writable: false }] },
  ],
};

let clock;
const at = (hhmm, date = '2026-11-27') => { clock = Date.parse(`${date}T${hhmm}:00+03:00`); }; // пятница, МСК
const advance = (sec) => { clock += sec * 1000; };
beforeEach(() => at('12:00'));

const quiet = { logInfoMessage: jest.fn(), logErrorMessage: jest.fn(), logDevMessage: jest.fn() };
const P = (room, item) => ({ room, item });
const LAMP = P('room01', 'sLamp01');
const PUMP = P('room02', 'aPump01');

async function harness({ scenarios = {}, settings, config = CONFIG, manifest = MANIFEST, modes = null, execResult } = {}) {
  const sent = [];
  const notes = [];
  let data = { settings, scenarios };
  const svc = createAutomationService({
    readScenarios: async () => data,
    readConfig: async () => config,
    readManifest: async () => manifest,
    readModes: async () => modes,
    listDIDs: async () => ['d1'],
    execute: async (args) => {
      sent.push(args.message);
      const result = execResult || { ok: true };
      svc.onCommand({ ...args, result }); // как commandGateway: наблюдатель видит и свои команды
      return result;
    },
    notify: async (msg) => { notes.push(msg.payload); },
    now: () => clock,
    log: quiet,
  });
  const settle = async () => {
    await svc.idle('d1');
    await new Promise((r) => setImmediate(r));
  };
  const take = async () => {
    await settle();
    const r = { cmds: sent.splice(0), notes: notes.splice(0) };
    return r;
  };
  const value = (request, room, item, v) => svc.onDevicePost('d1', { type: 'post', request, name: 'd1', payload: { room, item_name: item, item_value: v } });
  const sensor = (room, item, v) => value('sensors', room, item, v);
  const manual = (request, payload) => svc.onCommand({ dID: 'd1', message: { type: 'post', request, name: 'd1', payload }, source: 'app', result: { ok: true } });
  const setScenarios = async (sc, st) => {
    data = { settings: st, scenarios: sc };
    await svc.onScenarios('d1', data);
  };
  await svc.start();
  svc.stop(); // таймер — вручную: svc.tick()
  return { svc, take, sensor, value, manual, setScenarios, settle, sent };
}
const vals = (r) => r.cmds.map((c) => c.payload.value);

const evening = {
  title: 'Свет вечером',
  when: { time: { from: '18:00', to: '23:00' } },
  then: [{ set: LAMP, value: true }],
  else: [{ set: LAMP, value: false }],
};

describe('каталог точек и значения при старте', () => {
  test('точки config-файла и описания устройств; запись — setpoints и system, описание уточняет', () => {
    const c = buildCatalog(CONFIG, MANIFEST);
    expect(c.points['sensors|room01|dTemp01']).toMatchObject({ writable: false, source: 'devices' });
    expect(c.points['setpoints|room02|sTemp02']).toMatchObject({ writable: true, source: 'config' });
    expect(c.points['system|room02|aPump01']).toMatchObject({ writable: true, source: 'devices', device: 'pump' });
    const ro = buildCatalog(CONFIG, { devices: [{ id: 'x', points: [{ request: 'system', room: 'room02', item_name: 'aPump01', writable: false }] }] });
    expect(ro.points['system|room02|aPump01'].writable).toBe(false);
    expect(buildCatalog(null, null).points).toEqual({});
  });

  test('при старте — уставки и состояния из config-файла, датчики только свежие', () => {
    const now = Date.parse('2026-12-21T10:05:00+03:00');
    const cfg = {
      init: { x: 1 },
      room01: {
        sensors: { dTemp01: { value: '21.5', lastUpdate: '21.12.2026, 10:00:00' }, dOld: { value: 1, lastUpdate: '20.12.2026, 10:00:00' }, dNoTs: { value: 1 } },
        setpoints: { sTemp01: { value: 22, lastUpdate: '21.12.2026, 09:00:00' } },
        system: { aRelay: { value: true } },
      },
    };
    const v = initialValues(cfg, { now });
    expect(v['sensors|room01|dTemp01']).toEqual({ value: 21.5, ts: Date.parse('2026-12-21T10:00:00+03:00') });
    expect(v['sensors|room01|dOld']).toBeUndefined();
    expect(v['sensors|room01|dNoTs']).toBeUndefined();
    expect(v['setpoints|room01|sTemp01'].value).toBe(22);
    expect(v['system|room01|aRelay']).toEqual({ value: true, ts: now });
    expect(parseRuDate('1.2.2026')).toBeNull();
  });

  test('AUTOMATION_ENGINE: server по умолчанию, nodered — выполняет Node-RED', () => {
    expect(engineFromEnv({})).toBe('server');
    expect(engineFromEnv({ AUTOMATION_ENGINE: 'NodeRED' })).toBe('nodered');
    expect(engineFromEnv({ AUTOMATION_ENGINE: 'что-то' })).toBe('server');
  });
});

describe('переходы и команды', () => {
  test('на старте применяется текущее состояние; команда — post в commandGateway от автоматики', async () => {
    at('19:00');
    const h = await harness({ scenarios: { evening } });
    const r = await h.take();
    expect(r.cmds).toEqual([{
      type: 'post', request: 'setpoints', name: 'd1',
      payload: { room: 'room01', item_name: 'sLamp01', setKey: 'sLamp01', value: true, source: 'scenario', scenario: 'evening' },
    }]);
  });

  test('действия только на переходах; onStart: skip', async () => {
    at('17:59');
    const h = await harness({ scenarios: { evening: { ...evening, options: { onStart: 'skip' } } } });
    expect((await h.take()).cmds).toEqual([]);
    h.svc.tick();
    expect((await h.take()).cmds).toEqual([]);
    at('18:00');
    h.svc.tick();
    expect(vals(await h.take())).toEqual([true]);
    advance(5);
    h.svc.tick();
    expect((await h.take()).cmds).toEqual([]);
    at('23:00');
    h.svc.tick();
    expect(vals(await h.take())).toEqual([false]);
  });

  test('значения пересчитывают сценарии с этой точкой; гистерезис', async () => {
    const hot = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25, hysteresis: 1 },
      then: [{ set: LAMP, value: true }], else: [{ set: LAMP, value: false }],
    };
    const h = await harness({ scenarios: { hot }, config: { ...CONFIG, room01: { ...CONFIG.room01, sensors: { dTemp01: {}, dHum01: {} } } } });
    expect((await h.take()).cmds).toEqual([]); // нет данных — ничего
    h.sensor('room01', 'dHum01', 50);
    expect((await h.take()).cmds).toEqual([]);
    h.sensor('room01', 'dTemp01', 24);
    expect(vals(await h.take())).toEqual([false]);
    h.sensor('room01', 'dTemp01', '25.5'); // строка-число от устройства
    expect(vals(await h.take())).toEqual([true]);
    h.sensor('room01', 'dTemp01', 24.5);
    expect((await h.take()).cmds).toEqual([]);
    h.sensor('room01', 'dTemp01', 23.9);
    expect(vals(await h.take())).toEqual([false]);
  });

  test('onUnknown: else — безопасное состояние, но не раньше минуты после старта', async () => {
    const sc = {
      when: { point: P('room02', 'dTemp02'), op: 'lt', value: 10 },
      then: [{ set: PUMP, value: true }], else: [{ set: PUMP, value: false }],
      options: { onUnknown: 'else' },
    };
    const h = await harness({ scenarios: { sc } });
    expect((await h.take()).cmds).toEqual([]);
    advance(61);
    h.svc.tick();
    expect((await h.take()).cmds.map((c) => [c.request, c.payload.item_name, c.payload.value, c.payload.value_type])).toEqual([['system', 'aPump01', false, 'bool']]);
  });

  test('minOnSec: состояние держится минимальное время', async () => {
    const sc = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25 },
      then: [{ set: LAMP, value: true }], else: [{ set: LAMP, value: false }],
      options: { minOnSec: 300 },
    };
    const h = await harness({ scenarios: { sc } });
    h.sensor('room01', 'dTemp01', 20);
    await h.take();
    advance(10);
    h.sensor('room01', 'dTemp01', 26);
    expect(vals(await h.take())).toEqual([true]);
    advance(10);
    h.sensor('room01', 'dTemp01', 20);
    expect((await h.take()).cmds).toEqual([]);
    advance(300);
    h.svc.tick();
    expect(vals(await h.take())).toEqual([false]);
  });

  test('delaySec отменяется сменой состояния; repeatSec повторяет без отложенных', async () => {
    const sc = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25 },
      then: [{ set: LAMP, value: true }, { set: P('room02', 'sTemp02'), value: 18, delaySec: 60 }],
      else: [{ set: LAMP, value: false }],
      options: { onStart: 'skip', repeatSec: 120 },
    };
    const h = await harness({ scenarios: { sc } });
    h.sensor('room01', 'dTemp01', 20);
    h.sensor('room01', 'dTemp01', 26);
    advance(30);
    h.sensor('room01', 'dTemp01', 20);
    advance(40);
    await h.take();
    h.svc.tick();
    expect((await h.take()).cmds).toEqual([]); // отменено
    h.sensor('room01', 'dTemp01', 26);
    await h.take();
    advance(60);
    h.svc.tick();
    expect((await h.take()).cmds.map((c) => [c.payload.item_name, c.payload.value])).toEqual([['sTemp02', 18]]);
    advance(60);
    h.svc.tick();
    expect((await h.take()).cmds.map((c) => [c.payload.item_name, c.payload.value])).toEqual([['sLamp01', true]]);
  });

  test('значение другой точки (valueFrom)', async () => {
    const sc = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 0 },
      then: [{ set: P('room02', 'sTemp02'), valueFrom: { room: 'room01', item: 'dTemp01', offset: 2 } }],
    };
    const h = await harness({ scenarios: { sc }, config: { ...CONFIG, room01: { ...CONFIG.room01, sensors: {} } } });
    h.sensor('room01', 'dTemp01', 19);
    expect(vals(await h.take())).toEqual([21]);
  });

  test('запись в датчик — ошибка сценария, остальные работают', async () => {
    at('19:00');
    const bad = { when: { time: { from: '18:00', to: '23:00' } }, then: [{ set: P('room01', 'dTemp01'), value: 1 }] };
    const h = await harness({ scenarios: { evening, bad } });
    expect((await h.take()).cmds).toHaveLength(1);
    const snap = h.svc.snapshot('d1');
    expect(snap.invalid.bad[0]).toMatch(/нельзя записать/);
    expect(snap.scenarios.map((s) => [s.id, s.active])).toEqual([['evening', true]]);
  });
});

describe('надёжность', () => {
  const protect = {
    title: 'Защита', priority: 90,
    when: { point: P('room02', 'dPower01'), op: 'gt', value: 1500 },
    then: [{ set: PUMP, value: false }, { notify: 'Насос отключён', severity: 'alarm' }],
    options: { manualOverrideSec: 0 },
  };
  const heat = {
    title: 'Подогрев', priority: 40,
    when: { point: P('room02', 'dTemp02'), op: 'lt', value: 10 },
    then: [{ set: PUMP, value: true }], else: [{ set: PUMP, value: false }],
  };

  test('приоритет: точку держит старший; отпустил — младший применяет своё состояние', async () => {
    const h = await harness({ scenarios: { protect, heat } });
    h.sensor('room02', 'dPower01', 100);
    h.sensor('room02', 'dTemp02', 20);
    await h.take();
    h.sensor('room02', 'dPower01', 2000);
    let r = await h.take();
    expect(r.cmds.map((c) => [c.payload.scenario, c.payload.value])).toEqual([['protect', false]]);
    expect(r.notes).toEqual([{ message: 'Насос отключён', severity: 'alarm', level: 1, title: 'Защита' }]);
    h.sensor('room02', 'dTemp02', 5);
    expect((await h.take()).cmds).toEqual([]); // подогрев заблокирован
    h.sensor('room02', 'dPower01', 100);
    r = await h.take();
    expect(r.cmds.map((c) => [c.payload.scenario, c.payload.value])).toEqual([['heat', true]]);
  });

  test('ручная команда: сценарий ждёт свой manualOverrideSec, защита (0) — нет; затем состояние восстанавливается', async () => {
    at('19:00');
    const h = await harness({ scenarios: { evening, protect, heat } });
    h.sensor('room02', 'dTemp02', 5);
    await h.take();
    at('22:30');
    h.manual('setpoints', { room: ['room01'], setKey: 'sLamp01', value: false });
    expect(h.svc.snapshot('d1').claims['setpoints|room01|sLamp01']).toMatchObject({ by: 'manual' });
    at('23:00');
    h.svc.tick();
    expect((await h.take()).cmds).toEqual([]); // переход, но точка под ручным управлением
    advance(3600);
    h.svc.tick();
    expect(vals(await h.take())).toEqual([false]); // срок вышел — применяем текущее
    expect(h.svc.snapshot('d1').claims['setpoints|room01|sLamp01']).toMatchObject({ by: 'evening' });
    h.manual('system', { room: 'room02', item_name: 'aPump01', value: false });
    advance(5);
    h.sensor('room02', 'dPower01', 2000);
    expect((await h.take()).cmds.map((c) => c.payload.scenario)).toEqual(['protect']);
  });

  test('ручная команда в уставку — значение для условий (строка не равна true)', async () => {
    const sc = { when: { point: P('room01', 'sNightMode'), op: 'eq', value: true }, then: [{ set: LAMP, value: false }] };
    const h = await harness({ scenarios: { sc } });
    h.manual('setpoints', { room: 'room01', setKey: 'sNightMode', value: 'true' });
    expect((await h.take()).cmds).toEqual([]);
    h.manual('setpoints', { room: 'room01', setKey: 'sNightMode', value: true });
    expect(vals(await h.take())).toEqual([false]);
  });

  test('ограничение частоты команд в точку и одно предупреждение', async () => {
    const flap = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25 },
      then: [{ set: LAMP, value: true }], else: [{ set: LAMP, value: false }],
    };
    const h = await harness({ scenarios: { flap }, settings: { maxCommandsPerMin: 3 }, config: { room01: { setpoints: { sLamp01: {} } } } });
    const sent = [];
    const warn = [];
    for (let i = 0; i < 6; i++) {
      advance(1);
      h.sensor('room01', 'dTemp01', i % 2 ? 30 : 20);
      const r = await h.take();
      sent.push(...r.cmds);
      warn.push(...r.notes);
    }
    expect(sent).toHaveLength(3);
    expect(warn).toEqual([expect.objectContaining({ severity: 'warning', item_name: 'sLamp01' })]);
    advance(60);
    h.sensor('room01', 'dTemp01', 20);
    expect((await h.take()).cmds).toHaveLength(1);
  });

  test('режим «тест»: команд и оповещений нет, только журнал', async () => {
    at('19:00');
    const h = await harness({ scenarios: { evening: { ...evening, mode: 'test' } } });
    expect((await h.take()).cmds).toEqual([]);
    expect(h.svc.snapshot('d1').log.map((e) => e.ev)).toContain('тест');
  });

  test('оповещение не отправляется при старте и повторе', async () => {
    const h = await harness({ scenarios: { protect: { ...protect, options: { repeatSec: 60 } } }, config: { room02: { sensors: { dPower01: { value: 2000, lastUpdate: '27.11.2026, 12:00:00' } }, system: { aPump01: {} } } } });
    let r = await h.take();
    expect(r.cmds).toHaveLength(1);
    expect(r.notes).toEqual([]);
    advance(60);
    h.svc.tick();
    r = await h.take();
    expect(r.cmds).toHaveLength(1);
    expect(r.notes).toEqual([]);
  });

  test('ошибка выполнения команды — в журнал', async () => {
    at('19:00');
    const h = await harness({ scenarios: { evening }, execResult: { ok: false, error: 'Устройство не ответило' } });
    await h.take();
    expect(h.svc.snapshot('d1').log.find((e) => e.ev === 'ошибка команды').text).toMatch(/Устройство не ответило/);
  });
});

describe('правка сценариев, режимы, точки объекта', () => {
  test('правка: неизменённые сохраняют состояние, новый применяется', async () => {
    at('19:00');
    const h = await harness({ scenarios: { evening } });
    await h.take();
    const pump = { when: { time: { from: '18:00', to: '23:00' } }, then: [{ set: PUMP, value: true }] };
    await h.setScenarios({ evening, pump });
    expect((await h.take()).cmds.map((c) => c.payload.scenario)).toEqual(['pump']);
    await h.setScenarios({ evening: { ...evening, title: 'Другое' } });
    expect((await h.take()).cmds.map((c) => c.payload.scenario)).toEqual(['evening']); // изменён — заново
  });

  test('режимы: пока неизвестны — «неизвестно»; смена — переход', async () => {
    const guard = { when: { mode: 'guard' }, then: [{ set: PUMP, value: false }], else: [{ set: PUMP, value: true }] };
    const h = await harness({ scenarios: { guard } });
    expect((await h.take()).cmds).toEqual([]);
    h.svc.onModes('d1', ['home']);
    expect(vals(await h.take())).toEqual([true]);
    h.svc.onModes('d1', ['guard']);
    expect(vals(await h.take())).toEqual([false]);
  });

  test('режимы из файла при старте', async () => {
    const guard = { when: { mode: 'guard' }, then: [{ set: PUMP, value: false }] };
    const h = await harness({ scenarios: { guard }, modes: ['guard', 'eco'] });
    expect(vals(await h.take())).toEqual([false]);
  });

  test('появилась точка — сценарий с ошибкой «не найдена» заработает после проверки точек', async () => {
    const config = { room01: { setpoints: { sLamp01: {} } } };
    const sc = { when: { point: P('room01', 'dNew'), op: 'gt', value: 1 }, then: [{ set: LAMP, value: true }] };
    const h = await harness({ scenarios: { sc }, config, manifest: null });
    expect(h.svc.snapshot('d1').invalid.sc[0]).toMatch(/не найдена/);
    config.room01.sensors = { dNew: { value: 5 } };
    expect(await h.svc.refreshCatalog('d1')).toBe(true);
    expect(await h.svc.refreshCatalog('d1')).toBe(false); // без изменений — не перезагружается
    h.sensor('room01', 'dNew', 5);
    expect(vals(await h.take())).toEqual([true]);
  });

  test('чужие dID и сообщения без значения не мешают', async () => {
    const h = await harness({ scenarios: { evening } });
    h.svc.onDevicePost('other', { type: 'post', request: 'sensors', payload: { room: 'r', item_name: 'x', item_value: 1 } });
    h.svc.onDevicePost('d1', { type: 'post', request: 'sensors', payload: { room: 'r' } });
    h.svc.onDevicePost('d1', { type: 'message' });
    h.svc.onCommand({ dID: 'd1', message: { type: 'post', request: 'users', payload: {} }, source: 'app' });
    expect(h.svc.has('other')).toBe(false);
  });

  test('выключено (AUTOMATION_ENGINE=nodered): ничего не запускает', async () => {
    const svc = createAutomationService({ enabled: false, log: quiet });
    expect(await svc.start()).toBe(0);
    expect(await svc.ensure('d1')).toBeNull();
    expect(svc.snapshot('d1')).toMatchObject({ engine: 'nodered', running: false });
  });
});
