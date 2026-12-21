// Вкладка «4. Сценарии»: движок в среде, похожей на Node-RED (код функций из flows.json).
'use strict';

const fs = require('fs');
const path = require('path');

const flows = JSON.parse(fs.readFileSync(path.join(__dirname, '../flows.json'), 'utf8'));
const DEVICES = JSON.parse(fs.readFileSync(path.join(__dirname, '../devices.example.json'), 'utf8'));
const byId = new Map(flows.map((n) => [n.id, n]));

function store() {
  const data = {};
  return { get: (k) => data[k], set: (k, v) => { data[k] = v; }, data };
}

let clock;
beforeEach(() => {
  clock = Date.parse('2026-11-27T12:00:00+03:00'); // пятница, 12:00 МСК
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());
const at = (hhmm, date = '2026-11-27') => { clock = Date.parse(`${date}T${hhmm}:00+03:00`); };
const advance = (sec) => { clock += sec * 1000; };

function runtime(envVars = {}) {
  const global = store();
  const ctx = {};
  const nodes = {};
  const run = (name, msg) => {
    const n = flows.find((x) => x.type === 'function' && x.name === name);
    const flow = ctx[n.z] = ctx[n.z] || store();
    const node = nodes[name] = nodes[name] || { warn: jest.fn(), error: jest.fn(), status: jest.fn() };
    // eslint-disable-next-line no-new-func
    return new Function('msg', 'node', 'flow', 'global', 'env', n.func)(msg, node, flow, global, { get: (k) => envVars[k] });
  };
  run('Разбор конфигурации', { payload: JSON.stringify(DEVICES) });
  const engine = (msg) => run('Движок сценариев', msg) || [null, null, null, null];
  return { run, engine, global, nodes };
}

const cmds = (r) => (r[0] || []).map((m) => m.payload);
const notes = (r) => (r[1] || []).map((m) => m.payload);
const P = (room, item) => ({ room, item });
const LAMP = P('room01', 'sLamp01');
const PUMP = P('room02', 'aPump01');

function load(rt, scenarios, settings) {
  return rt.engine({ topic: 'scenarios/file', payload: JSON.stringify({ settings, scenarios }) });
}
const values = (rt, list) => rt.engine({ topic: 'values', payload: list.map(([key, value]) => ({ key, value })), ts: clock });
const tick = (rt) => rt.engine({ topic: 'tick' });

const evening = {
  title: 'Свет вечером',
  when: { time: { from: '18:00', to: '23:00' } },
  then: [{ set: LAMP, value: true }],
  else: [{ set: LAMP, value: false }],
};

describe('связи вкладки', () => {
  test('движок получает файл, сервер, значения, ручные команды, конфигурацию, таймер; выходы — в устройства и оповещения', () => {
    const engine = flows.find((n) => n.type === 'function' && n.name === 'Движок сценариев');
    const feeding = flows.filter((n) => (n.wires || []).flat().includes(engine.id)).map((n) => n.name).sort();
    expect(feeding).toEqual(['Значения точек', 'Новая конфигурация', 'Ручные команды', 'Состояние', 'Сценарии с сервера', 'Таймер 5 с', 'Чтение сценариев'].sort());
    const linkTargets = (name) => byId.get(engine.wires[name === 'cmd' ? 0 : 1][0]).links.map((l) => byId.get(l).name);
    expect(linkTargets('cmd')).toEqual(['Команды сервера']);
    expect(linkTargets('notify')).toEqual(['Оповещение']);
    const cmdIn = flows.find((n) => n.type === 'link in' && n.name === 'Команды сервера');
    expect(byId.get(cmdIn.wires[0][0]).name).toBe('Команда → устройство');
    const catchFile = flows.find((n) => n.type === 'catch' && n.name === 'Нет файла сценариев');
    expect(byId.get(catchFile.scope[0]).name).toBe('Чтение сценариев');
  });

  test('путь к файлу: NR_SCENARIOS_FILE или рядом с devices.json', () => {
    const files = (env) => runtime(env).run('Путь к файлу сценариев', {})[0].map((m) => [m.topic, m.filename]);
    expect(files({ NR_DEVICES_FILE: '/webApp/nRed/devices.json' })).toEqual([
      ['scenarios/file', '/webApp/nRed/scenarios.json'], ['modes/file', '/webApp/nRed/modes.json']]);
    expect(files({ NR_SCENARIOS_FILE: '/x/s.json', NR_MODES_FILE: '/x/m.json' })).toEqual([['scenarios/file', '/x/s.json'], ['modes/file', '/x/m.json']]);
  });

  test('нет файла — тихо; другая ошибка — в отладку', () => {
    const rt = runtime();
    expect(rt.run('Ошибка файла', { error: { message: "Error: ENOENT: no such file or directory, open '/x'" } })).toBeNull();
    expect(rt.run('Ошибка файла', { error: { message: 'EACCES' } })).toMatchObject({ error: { message: 'EACCES' } });
  });

  test('нормализация отдаёт все значения (без deadband), сервер присылает сценарии на выход 4', () => {
    const rt = runtime();
    const keys = rt.global.get('nr').byTopic['zigbee2mqtt/th_living'];
    rt.run('Нормализация', { topic: 'zigbee2mqtt/th_living', payload: { temperature: 21.04 }, keys });
    const r = rt.run('Нормализация', { topic: 'zigbee2mqtt/th_living', payload: { temperature: 21.05 }, keys });
    expect(r[0]).toBeNull(); // deadband: на сервер не уходит
    expect(r[1]).toEqual({ topic: 'values', payload: [{ key: 'sensors|room01|dTemp01', value: 21.1 }], ts: clock });
    const m = { type: 'post', request: 'scenarios', name: 'igumen', payload: { scenarios: {} } };
    expect(rt.run('Разбор сообщений сервера', { payload: JSON.stringify(m) })[3]).toMatchObject({ topic: 'post/scenarios' });
  });
});

describe('переходы и команды', () => {
  test('файл до конфигурации ждёт её; на старте применяется текущее состояние', () => {
    const rt = runtime();
    rt.global.set('nr', undefined);
    load(rt, { evening });
    expect(rt.nodes['Движок сценариев'].status).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'ждём конфигурацию устройств' }));
    rt.run('Разбор конфигурации', { payload: JSON.stringify(DEVICES) });
    const r = rt.engine({ topic: 'config', payload: {} });
    expect(cmds(r)).toEqual([{
      type: 'post', request: 'setpoints', name: 'igumen',
      payload: { room: 'room01', item_name: 'sLamp01', setKey: 'sLamp01', value: false, source: 'scenario', scenario: 'evening' },
    }]);
  });

  test('команда сценария проходит через «Команда → устройство» в MQTT', () => {
    const rt = runtime();
    at('19:00');
    const r = load(rt, { evening });
    const mqtt = rt.run('Команда → устройство', r[0][0]);
    expect(mqtt[0]).toMatchObject({ topic: 'zigbee2mqtt/relay_lamp/set', payload: { state: 'ON' } });
  });

  test('действия только на переходах; onStart: skip', () => {
    const rt = runtime();
    at('17:59');
    expect(cmds(load(rt, { evening: { ...evening, options: { onStart: 'skip' } } }))).toEqual([]);
    expect(cmds(tick(rt))).toEqual([]);
    at('18:00');
    expect(cmds(tick(rt)).map((c) => c.payload.value)).toEqual([true]);
    advance(5);
    expect(cmds(tick(rt))).toEqual([]);
    at('23:00');
    expect(cmds(tick(rt)).map((c) => c.payload.value)).toEqual([false]);
  });

  test('значения пересчитывают только сценарии с этой точкой; нет данных — состояние не меняется', () => {
    const rt = runtime();
    const hot = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25, hysteresis: 1 },
      then: [{ set: LAMP, value: true }], else: [{ set: LAMP, value: false }],
    };
    expect(cmds(load(rt, { hot }))).toEqual([]); // нет данных — ничего
    expect(cmds(values(rt, [['sensors|room01|dHum01', 50]]))).toEqual([]);
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 24]])).map((c) => c.payload.value)).toEqual([false]);
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 25.5]])).map((c) => c.payload.value)).toEqual([true]);
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 24.5]]))).toEqual([]); // гистерезис
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 23.9]])).map((c) => c.payload.value)).toEqual([false]);
  });

  test('onUnknown: else — безопасное состояние, но не раньше минуты после старта', () => {
    const rt = runtime();
    const sc = {
      when: { point: P('room02', 'dTemp02'), op: 'lt', value: 10 },
      then: [{ set: PUMP, value: true }], else: [{ set: PUMP, value: false }],
      options: { onUnknown: 'else' },
    };
    expect(cmds(load(rt, { sc }))).toEqual([]);
    advance(61);
    expect(cmds(tick(rt)).map((c) => [c.request, c.payload.item_name, c.payload.value])).toEqual([['system', 'aPump01', false]]);
  });

  test('minOnSec / minOffSec: состояние держится минимальное время', () => {
    const rt = runtime();
    const sc = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25 },
      then: [{ set: LAMP, value: true }], else: [{ set: LAMP, value: false }],
      options: { minOnSec: 300 },
    };
    load(rt, { sc });
    values(rt, [['sensors|room01|dTemp01', 20]]);
    advance(10);
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 26]])).map((c) => c.payload.value)).toEqual([true]);
    advance(10);
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 20]]))).toEqual([]);
    advance(300);
    expect(cmds(tick(rt)).map((c) => c.payload.value)).toEqual([false]);
  });

  test('delaySec: отложенное действие; смена состояния его отменяет; repeatSec повторяет', () => {
    const rt = runtime();
    const sc = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25 },
      then: [{ set: LAMP, value: true }, { set: P('room02', 'sTemp02'), value: 18, delaySec: 60 }],
      else: [{ set: LAMP, value: false }],
      options: { onStart: 'skip', repeatSec: 120 },
    };
    load(rt, { sc });
    values(rt, [['sensors|room01|dTemp01', 20]]);
    values(rt, [['sensors|room01|dTemp01', 26]]);
    advance(30);
    values(rt, [['sensors|room01|dTemp01', 20]]);
    advance(40);
    expect(cmds(tick(rt))).toEqual([]); // отменено
    values(rt, [['sensors|room01|dTemp01', 26]]);
    advance(60);
    expect(cmds(tick(rt)).map((c) => [c.payload.item_name, c.payload.value])).toEqual([['sTemp02', 18]]);
    advance(60);
    expect(cmds(tick(rt)).map((c) => [c.payload.item_name, c.payload.value])).toEqual([['sLamp01', true]]); // повтор без отложенных
  });

  test('значение другой точки (valueFrom)', () => {
    const rt = runtime();
    const sc = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 0 },
      then: [{ set: P('room02', 'sTemp02'), valueFrom: { room: 'room01', item: 'dTemp01', offset: 2 } }],
    };
    load(rt, { sc });
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 19]])).map((c) => c.payload.value)).toEqual([21]);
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

  test('приоритет: точку держит старший; отпустил — младший применяет своё состояние', () => {
    const rt = runtime();
    load(rt, { protect, heat });
    values(rt, [['sensors|room02|dPower01', 100], ['sensors|room02|dTemp02', 20]]);
    let r = values(rt, [['sensors|room02|dPower01', 2000]]);
    expect(cmds(r).map((c) => [c.payload.scenario, c.payload.value])).toEqual([['protect', false]]);
    expect(notes(r)).toEqual([{ message: 'Насос отключён', severity: 'alarm', level: 1, title: 'Защита' }]);
    expect(cmds(values(rt, [['sensors|room02|dTemp02', 5]]))).toEqual([]); // подогрев заблокирован
    r = values(rt, [['sensors|room02|dPower01', 100]]);
    expect(cmds(r).map((c) => [c.payload.scenario, c.payload.value])).toEqual([['heat', true]]);
  });

  test('ручная команда: сценарий ждёт свой manualOverrideSec, защита (0) — нет; затем состояние восстанавливается', () => {
    const rt = runtime();
    at('19:00');
    load(rt, { evening, protect, heat });
    values(rt, [['sensors|room02|dPower01', 100], ['sensors|room02|dTemp02', 5]]);
    at('22:30');
    const manual = (m) => rt.engine({ topic: `post/${m.request}`, payload: { type: 'post', name: 'igumen', ...m } });
    manual({ request: 'setpoints', payload: { room: ['room01'], setKey: 'sLamp01', value: false } });
    at('23:00');
    expect(cmds(tick(rt))).toEqual([]); // переход, но точка под ручным управлением
    advance(3600);
    expect(cmds(tick(rt)).map((c) => c.payload.value)).toEqual([false]); // срок вышел — применяем текущее
    manual({ request: 'system', payload: { room: 'room02', item_name: 'aPump01', value: false } });
    advance(5);
    const r = values(rt, [['sensors|room02|dPower01', 2000]]);
    expect(cmds(r).map((c) => c.payload.scenario)).toEqual(['protect']);
  });

  test('ручная команда в виртуальную уставку — значение для условий', () => {
    const rt = runtime();
    const sc = {
      when: { point: P('room01', 'sNightMode'), op: 'eq', value: true },
      then: [{ set: LAMP, value: false }],
    };
    load(rt, { sc });
    const r = rt.engine({ topic: 'post/setpoints', payload: { type: 'post', request: 'setpoints', payload: { room: 'room01', setKey: 'sNightMode', value: 'true' } } });
    expect(cmds(r)).toEqual([]); // 'true' — строка, не равна true
    const r2 = rt.engine({ topic: 'post/setpoints', payload: { type: 'post', request: 'setpoints', payload: { room: 'room01', setKey: 'sNightMode', value: true } } });
    expect(cmds(r2).map((c) => c.payload.value)).toEqual([false]);
  });

  test('ограничение частоты команд в точку и одно предупреждение', () => {
    const rt = runtime();
    const flap = {
      when: { point: P('room01', 'dTemp01'), op: 'gt', value: 25 },
      then: [{ set: LAMP, value: true }], else: [{ set: LAMP, value: false }],
    };
    load(rt, { flap }, { maxCommandsPerMin: 3 });
    const sent = [];
    const warn = [];
    for (let i = 0; i < 6; i++) {
      advance(1);
      const r = values(rt, [['sensors|room01|dTemp01', i % 2 ? 30 : 20]]);
      sent.push(...cmds(r));
      warn.push(...notes(r));
    }
    expect(sent).toHaveLength(3);
    expect(warn).toEqual([expect.objectContaining({ severity: 'warning', item_name: 'sLamp01' })]);
    advance(60);
    expect(cmds(values(rt, [['sensors|room01|dTemp01', 20]]))).toHaveLength(1);
  });

  test('режим «тест»: команд и оповещений нет, только журнал', () => {
    const rt = runtime();
    at('19:00');
    const r = load(rt, { evening: { ...evening, mode: 'test' } });
    expect(cmds(r)).toEqual([]);
    expect(r[3].map((m) => m.payload.ev)).toContain('тест');
  });

  test('оповещение не отправляется при старте и повторе', () => {
    const rt = runtime();
    values(rt, [['sensors|room02|dPower01', 2000]]);
    const r = load(rt, { protect: { ...protect, options: { repeatSec: 60 } } });
    expect(cmds(r)).toHaveLength(1);
    expect(notes(r)).toEqual([]);
    advance(60);
    const r2 = tick(rt);
    expect(cmds(r2)).toHaveLength(1);
    expect(notes(r2)).toEqual([]);
  });

  test('сценарии с ошибками отключены, остальные работают', () => {
    const rt = runtime();
    at('19:00');
    const r = load(rt, { evening, bad: { when: { days: [9] }, then: [{ set: LAMP, value: true }] } });
    expect(cmds(r)).toHaveLength(1);
    expect(rt.nodes['Движок сценариев'].warn).toHaveBeenCalledWith(expect.stringMatching(/^сценарий bad: .* — отключён$/));
    expect(rt.engine({ topic: 'scenarios/file', payload: '{bad' })).toEqual([null, null, null, null]);
    expect(rt.nodes['Движок сценариев'].error).toHaveBeenCalled();
  });
});

describe('сценарии с сервера', () => {
  test('сохраняются в файл; после этого локальный файл не читается; неизменённые сохраняют состояние', () => {
    const rt = runtime({ NR_DEVICES_FILE: '/webApp/nRed/devices.json' });
    rt.run('Путь к файлу сценариев', {});
    at('19:00');
    const srv = (scenarios) => rt.engine({ topic: 'post/scenarios', payload: { type: 'post', request: 'scenarios', payload: { scenarios } } });
    let r = srv({ evening });
    expect(r[2]).toEqual([{ filename: '/webApp/nRed/scenarios.json', payload: JSON.stringify({ scenarios: { evening } }, null, 2) }]);
    expect(cmds(r)).toHaveLength(1);
    r = srv({ evening, other: { ...evening, title: 'Другой' } });
    expect(cmds(r).map((c) => c.payload.scenario)).toEqual(['other']); // evening уже применён
    expect(cmds(load(rt, {}))).toEqual([]);
    const dump = rt.engine({ topic: 'dump' })[3];
    expect(dump.payload).toMatchObject({ source: 'server', scenarios: [expect.objectContaining({ id: 'evening', active: true }), expect.objectContaining({ id: 'other' })] });
  });

  test('engine: server — сервер выполняет сам: пустой набор, команд нет, файл не исполняется', () => {
    const rt = runtime({ NR_DEVICES_FILE: '/webApp/nRed/devices.json' });
    at('19:00');
    const r = rt.engine({ topic: 'post/scenarios', payload: { type: 'post', request: 'scenarios', payload: { settings: {}, scenarios: {}, engine: 'server' } } });
    expect(cmds(r)).toEqual([]);
    expect(rt.nodes['Движок сценариев'].status).toHaveBeenLastCalledWith({ fill: 'blue', shape: 'ring', text: 'сценарии выполняет сервер' });
    expect(cmds(load(rt, { evening }))).toEqual([]); // локальный файл после сервера не читается
  });

  // Регрессия: при старте Node-RED сервер присылает сценарии (ответ на init_ws) раньше, чем
  // отработает узел «Путь к файлу сценариев». Раньше копия тогда не записывалась и оставалась
  // устаревшей: Node-RED, перезапущенный без сервера, работал бы по старым сценариям.
  test('копия записывается, даже если сценарии пришли раньше узла пути', () => {
    const rt = runtime({ NR_DEVICES_FILE: '/webApp/nRed/devices.json' });
    at('19:00');
    const r = rt.engine({ topic: 'post/scenarios', payload: { type: 'post', request: 'scenarios', payload: { scenarios: { evening } } } });
    expect(r[2]).toEqual([{ filename: '/webApp/nRed/scenarios.json', payload: JSON.stringify({ scenarios: { evening } }, null, 2) }]);
  });

  test('NR_SCENARIOS_FILE задаёт путь копии и для движка', () => {
    const rt = runtime({ NR_DEVICES_FILE: '/webApp/nRed/devices.json', NR_SCENARIOS_FILE: '/data/scn.json' });
    const r = rt.engine({ topic: 'post/scenarios', payload: { type: 'post', request: 'scenarios', payload: { scenarios: { evening } } } });
    expect(r[2][0].filename).toBe('/data/scn.json');
  });
});

describe('режимы работы', () => {
  const guardLight = {
    title: 'Охрана: свет',
    when: { mode: 'guard' },
    then: [{ set: LAMP, value: true }],
    else: [{ set: LAMP, value: false }],
  };
  const srvModes = (rt, active) => rt.engine({ topic: 'post/modes', payload: { type: 'post', request: 'modes', name: 'igumen', payload: { active, changedBy: 'ivan' } } });

  test('сервер присылает режимы на выход 4 «Сценарии с сервера»', () => {
    const rt = runtime();
    const m = { type: 'post', request: 'modes', name: 'igumen', payload: { active: ['home'] } };
    expect(rt.run('Разбор сообщений сервера', { payload: JSON.stringify(m) })[3]).toMatchObject({ topic: 'post/modes' });
  });

  test('пока режимы неизвестны — условие «неизвестно»; смена режима — переход then / else', () => {
    const rt = runtime({ NR_DEVICES_FILE: '/webApp/nRed/devices.json' });
    load(rt, { guardLight });
    expect(cmds(tick(rt))).toEqual([]); // режимов ещё нет
    let r = srvModes(rt, ['home']);
    expect(r[2]).toEqual([{ filename: '/webApp/nRed/modes.json', payload: JSON.stringify({ active: ['home'], changedAt: null, changedBy: 'ivan' }, null, 2) }]);
    expect(cmds(r).map((c) => c.payload.value)).toEqual([false]); // старт: применяется текущее состояние
    r = srvModes(rt, ['guard', 'eco']);
    expect(cmds(r).map((c) => c.payload.value)).toEqual([true]);
    r = srvModes(rt, ['guard', 'eco']); // без изменений — без действий
    expect(cmds(r)).toEqual([]);
    r = srvModes(rt, []);
    expect(cmds(r).map((c) => c.payload.value)).toEqual([false]);
  });

  test('«НЕ режим» и неизвестный режим', () => {
    const rt = runtime();
    const r = load(rt, { away: { title: 'Не дома', when: { not: { mode: 'home' } }, then: [{ notify: 'нет' }] }, bad: { title: 'x', when: { mode: 'party' }, then: [{ notify: 'x' }] } });
    const dump = rt.engine({ topic: 'dump' })[3].payload;
    expect(dump.invalid.bad.join(' ')).toContain('mode — home, guard, eco, normal');
    expect(dump.scenarios.map((s) => s.id)).toEqual(['away']);
    expect(r).toBeDefined();
  });

  test('файл режимов читается при старте, но копия с сервера важнее', () => {
    const rt = runtime();
    load(rt, { guardLight });
    rt.engine({ topic: 'modes/file', payload: JSON.stringify({ active: ['guard'] }) });
    expect(rt.engine({ topic: 'dump' })[3].payload).toMatchObject({ modes: ['guard'], modesSource: 'file' });
    srvModes(rt, ['home']);
    expect(rt.engine({ topic: 'modes/file', payload: JSON.stringify({ active: ['guard'] }) })).toEqual([null, null, null, null]);
    expect(rt.engine({ topic: 'dump' })[3].payload).toMatchObject({ modes: ['home'], modesSource: 'server' });
  });

  test('нет файла режимов — тихо, ошибка чтения — в отладку', () => {
    const rt = runtime();
    expect(rt.run('Ошибка файла', { topic: 'modes/file', error: { code: 'ENOENT', message: 'ENOENT' } })).toBeNull();
    expect(rt.run('Ошибка файла', { topic: 'modes/file', error: { message: 'EACCES' } })).toMatchObject({ topic: 'modes/file' });
  });
});
