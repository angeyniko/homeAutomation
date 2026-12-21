// Потоки Node-RED (flows.json): сборка, связи узлов и код функций.
// Функции выполняются так же, как в узле function Node-RED: тело с аргументами
// msg, node, flow, global, env; контексты — простые хранилища в памяти.
'use strict';

const fs = require('fs');
const path = require('path');
const { json } = require('../build.js');

const FLOWS_FILE = path.join(__dirname, '../flows.json');
const EXAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, '../devices.example.json'), 'utf8'));
const flows = JSON.parse(fs.readFileSync(FLOWS_FILE, 'utf8'));
const byId = new Map(flows.map((n) => [n.id, n]));

function store(initial = {}) {
  const data = { ...initial };
  return { get: (k) => data[k], set: (k, v) => { data[k] = v; }, data };
}

// Как Node-RED: на выход — сообщение (объект), null или массив сообщений; массив в массиве
// («Function tried to send a message of type Array») и не объект — ошибка
function checkShape(name, outputs, result) {
  if (result === null || result === undefined) return;
  const isMsg = (m) => m === null || m === undefined || (typeof m === 'object' && !Array.isArray(m));
  const outs = outputs > 1 || Array.isArray(result) ? result : [result];
  if (!Array.isArray(outs)) throw new Error(`${name}: при ${outputs} выходах нужен массив`);
  outs.forEach((o, i) => {
    const ok = Array.isArray(o) ? o.every(isMsg) : isMsg(o);
    if (!ok) throw new Error(`${name}: выход ${i + 1} — не сообщение: ${JSON.stringify(o).slice(0, 80)}`);
  });
}

// Среда выполнения: глобальный контекст общий, flow — у каждой вкладки свой
function runtime(envVars = {}) {
  const global = store();
  const flowsCtx = {};
  const run = (name, msg) => {
    const n = flows.find((x) => x.type === 'function' && x.name === name);
    if (!n) throw new Error(`нет функции ${name}`);
    const flow = flowsCtx[n.z] = flowsCtx[n.z] || store();
    const node = { warn: jest.fn(), error: jest.fn(), status: jest.fn() };
    const env = { get: (k) => envVars[k] };
    // eslint-disable-next-line no-new-func
    const result = new Function('msg', 'node', 'flow', 'global', 'env', n.func)(msg, node, flow, global, env);
    checkShape(name, n.outputs, result);
    return { result, node, flow };
  };
  const flowOf = (tabLabel) => {
    const tab = flows.find((n) => n.type === 'tab' && n.label === tabLabel);
    return flowsCtx[tab.id] = flowsCtx[tab.id] || store();
  };
  return { run, global, flowOf };
}

function loaded(config = EXAMPLE) {
  const rt = runtime();
  const r = rt.run('Разбор конфигурации', { payload: JSON.stringify(config) });
  return { ...rt, summary: r.result[0].payload, parseNode: r.node, parsed: r.result };
}

// «Предобработка MQTT»: выход 1 — данные устройств (выход 2 — поиск устройств)
const pre = (r) => (r ? r[0] : null);

const posts = (result) => (result && result[0] ? result[0].map((m) => m.payload) : []);

describe('сборка и структура flows.json', () => {
  test('flows.json собран из текущих функций (npm run build)', () => {
    expect(fs.readFileSync(FLOWS_FILE, 'utf8')).toBe(json());
  });

  test('пять вкладок, провода и link-связи указывают на существующие узлы', () => {
    expect(flows.filter((n) => n.type === 'tab').map((n) => n.label))
      .toEqual(['1. Инициализация', '2. Устройства', '3. Коммуникации', '4. Сценарии', '5. Поиск устройств']);
    for (const n of flows) {
      for (const w of (n.wires || []).flat()) expect(byId.has(w)).toBe(true);
      for (const l of n.links || []) {
        expect(byId.get(l).links).toContain(n.id); // связь записана с обеих сторон
      }
      if (n.type === 'function') expect(n.wires).toHaveLength(n.outputs);
    }
    expect(new Set(flows.map((n) => n.id)).size).toBe(flows.length);
  });

  test('код функций компилируется, @include заменён', () => {
    for (const n of flows.filter((x) => x.type === 'function')) {
      expect(() => new Function('msg', 'node', 'flow', 'global', 'env', n.func)).not.toThrow();
      expect(n.func).not.toMatch(/@include/);
    }
  });

  test('подписки MQTT динамические, сервер — через websocket-client', () => {
    const mqttIn = flows.find((n) => n.type === 'mqtt in');
    expect(mqttIn.inputs).toBe(1);
    expect(flows.find((n) => n.type === 'websocket-client').path).toBe('ws://127.0.0.1:9200/?id=nodered');
  });
});

describe('Инициализация', () => {
  test('путь к файлу из NR_DEVICES_FILE или по умолчанию', () => {
    expect(runtime({ NR_DEVICES_FILE: '/x/d.json' }).run('Путь к файлу', {}).result.filename).toBe('/x/d.json');
    expect(runtime().run('Путь к файлу', {}).result.filename).toBe('/home/webApp/nodered/devices.json');
  });

  test('пример разбирается без замечаний', () => {
    const { summary, global } = loaded();
    expect(summary).toMatchObject({ dID: 'igumen', devices: 4, points: 10, warnings: [] });
    const nr = global.get('nr');
    expect(nr.byTopic['zigbee2mqtt/th_living']).toHaveLength(3);
    expect(nr.points['setpoints|room02|sTemp02'].set).toMatchObject({ topic: 'zigbee2mqtt/trv_boiler/set', field: 'current_heating_setpoint', qos: 1 });
    expect(nr.devices.relay_lamp.poll).toMatchObject({ topic: 'zigbee2mqtt/relay_lamp/get', intervalMs: 300000 });
    expect(summary.topics).toEqual(expect.arrayContaining(['stat/pump/POWER', 'tele/pump/SENSOR']));
  });

  test('ошибочные устройства и точки пропускаются, остальные работают', () => {
    const { summary, global, parseNode } = loaded({
      dID: 'd1',
      devices: [
        { id: 'a', topic: 'x/a', room: 'room01', points: [
          { item_name: 'dTemp01' },
          { item_name: 'dTemp01' },                         // повтор
          { item_name: 'dX', request: 'bad' },              // request
          { item_name: 'dY', type: 'float' },               // type
          { path: 'v' },                                    // нет item_name
          { item_name: 'xp1', request: 'setpoints', set: { topic: 'x/+/set' } }, // имя без s и + в set
        ] },
        { id: 'a', topic: 'x/b' },                          // повтор id
        { topic: 'x/c' },                                   // нет id
        { id: 'w', topic: 'x/w/#', room: 'room02', points: [{ item_name: 'dHum01' }] },
      ],
    });
    expect(summary.points).toBe(3);
    // 8 ошибок точек и устройств + 3 точки в комнатах, которых нет в rooms
    expect(summary.warnings).toHaveLength(11);
    expect(parseNode.warn).toHaveBeenCalledTimes(11);
    expect(summary.warnings.filter((w) => /нет в rooms/.test(w))).toHaveLength(3);
    const nr = global.get('nr');
    expect(nr.points['setpoints|room01|xp1'].set).toBeNull();
    expect(nr.wildcards).toEqual([{ topic: 'x/w/#', keys: ['sensors|room02|dHum01'] }]);
  });

  test('некорректный JSON и отсутствие dID — ошибка, global не меняется', () => {
    const rt = runtime();
    const bad = rt.run('Разбор конфигурации', { payload: '{oops' });
    expect(bad.result.slice(0, 2)).toEqual([null, null]);
    expect(bad.node.error).toHaveBeenCalled();
    expect(rt.run('Разбор конфигурации', { payload: { dID: '../x', devices: [] } }).result[0]).toBeNull();
    expect(rt.global.get('nr')).toBeUndefined();
  });

  test('неизвестные поля и комнаты без описания — замечание, точка работает', () => {
    const { summary, global } = loaded({
      dID: 'd1',
      comment: 'пояснение',
      rooms: { room01: { title: 'Кухня' } },
      devices: [{ id: 'a', topic: 'x/a', room: 'room01', timeout: 30, _note: 'ок', points: [
        { item_name: 'dTemp01', deadbnad: 0.2, set: { feild: 'x' } },
        { item_name: 'dTemp02', room: 'room1' },
      ] }],
    });
    expect(summary.points).toBe(2);
    expect(summary.warnings).toEqual([
      'устройство a: неизвестное поле timeout — не используется (опечатка?)',
      'устройство a, точка dTemp01: неизвестное поле deadbnad — не используется (опечатка?)',
      'устройство a, точка dTemp01, set: неизвестное поле feild — не используется (опечатка?)',
      'устройство a, точка dTemp02: комнаты room1 нет в rooms — на сервере она появится как «Комната-room1»',
    ]);
    expect(global.get('nr').points['sensors|room1|dTemp02']).toBeDefined();
  });

  test('описание устройств для сервера: комнаты, точки, версия меняется вместе с файлом', () => {
    const { global } = loaded();
    const m = global.get('nr').manifest;
    expect(m).toMatchObject({ source: 'file', warnings: [], rooms: { room01: { title: 'Гостиная', group: '1 этаж' } } });
    expect(m.devices.map((d) => d.id)).toEqual(['th_living', 'relay_lamp', 'trv_boiler', 'tasmota_pump']);
    expect(m.devices[2].points).toContainEqual({ request: 'setpoints', room: 'room02', item_name: 'sTemp02', type: 'num', writable: true, min: 5, max: 30 });
    expect(m.devices[0].points[0]).toMatchObject({ item_name: 'dTemp01', writable: false });
    expect(JSON.stringify(m.devices)).not.toMatch(/\/set"/); // в списке точек топиков записи нет
    expect(m.config).toEqual(EXAMPLE);                            // исходный текст — для редактора
    expect(m.version).toMatch(/^[0-9a-f]{8}$/);
    expect(loaded().global.get('nr').manifest.version).toBe(m.version);
    const changed = JSON.parse(JSON.stringify(EXAMPLE));
    changed.rooms.room01.title = 'Зал';
    expect(loaded(changed).global.get('nr').manifest.version).not.toBe(m.version);
  });

  test('рабочая копия: пишется при изменении файла, читается, если файл испорчен', () => {
    const rt = runtime({ NR_DEVICES_FILE: '/d/devices.json' });
    const raw = JSON.stringify(EXAMPLE);
    const first = rt.run('Разбор конфигурации', { payload: raw }).result;
    expect(first[1]).toEqual({ filename: '/d/devices.last-good.json', payload: raw });
    expect(rt.run('Разбор конфигурации', { payload: raw }).result[1]).toBeNull(); // не изменился — не пишем

    // Старт с испорченным файлом: конфигурации в памяти нет → читаем рабочую копию
    const fresh = runtime({ NR_DEVICES_FILE: '/d/devices.json' });
    const bad = fresh.run('Разбор конфигурации', { payload: '{"dID": "igumen",' }).result;
    expect(bad[0]).toBeNull();
    expect(bad[2]).toMatchObject({ filename: '/d/devices.last-good.json', fromLastGood: true, reason: expect.stringMatching(/ошибка JSON/) });
    const fromCopy = fresh.run('Разбор конфигурации', { ...bad[2], payload: raw });
    expect(fromCopy.result[0].payload).toMatchObject({ dID: 'igumen', devices: 4 });
    expect(fromCopy.result[1]).toBeNull(); // копию копией не перезаписываем
    const nr = fresh.global.get('nr');
    expect(nr.manifest.source).toBe('lastGood');
    expect(nr.manifest.warnings[0]).toMatch(/работает рабочая копия/);
    // Испорчена и копия — дальше не читаем (без зацикливания)
    const both = runtime().run('Разбор конфигурации', { fromLastGood: true, payload: '{' });
    expect(both.result).toEqual([null, null, null]);
    expect(both.node.error).toHaveBeenCalledWith(expect.stringMatching(/рабочая копия/), expect.anything());

    // Перечитали испорченный файл во время работы — остаётся конфигурация в памяти
    expect(rt.run('Разбор конфигурации', { payload: '{' }).result).toEqual([null, null, null]);
    expect(rt.global.get('nr').dID).toBe('igumen');
  });

  test('нет devices.json: читаем рабочую копию; нет и её — только сообщение', () => {
    const rt = runtime({ NR_DEVICES_FILE: '/d/devices.json' });
    const err = (name) => ({ error: { message: 'ENOENT', source: { name } } });
    expect(rt.run('Нет файла устройств', err('Чтение devices.json')).result)
      .toEqual({ filename: '/d/devices.last-good.json', fromLastGood: true, reason: 'файл не прочитан: ENOENT' });
    const none = rt.run('Нет файла устройств', { ...err('Чтение рабочей копии'), fromLastGood: true });
    expect(none.result).toBeNull();
    expect(none.node.warn).toHaveBeenCalledWith(expect.stringMatching(/создайте devices.json/));
    rt.global.set('nr', { dID: 'x' });
    expect(rt.run('Нет файла устройств', err('Чтение devices.json')).result).toBeNull(); // есть конфигурация в памяти
  });

  test('проводка: разбор → запись и чтение рабочей копии, catch только на чтение файлов', () => {
    const node = (name) => flows.find((n) => n.name === name && n.z === flows.find((t) => t.label === '1. Инициализация').id);
    const parse = node('Разбор конфигурации');
    expect(parse.wires[1]).toEqual([node('Запись рабочей копии').id]);
    expect(parse.wires[2]).toEqual([node('Чтение рабочей копии').id]);
    expect(node('Чтение рабочей копии').wires).toEqual([[parse.id]]);
    expect(node('Файл не прочитан').scope).toEqual([node('Чтение devices.json').id, node('Чтение рабочей копии').id]);
    expect(node('Нет файла устройств').wires).toEqual([[node('Чтение рабочей копии').id]]);
  });
});

describe('Правка устройств из приложения', () => {
  const NEW = { id: 'th_bath', title: 'Ванная', topic: 'zigbee2mqtt/th_bath', room: 'room01',
    points: [{ path: 'temperature', item_name: 'dTemp09', decimals: 1 }] };
  function edit(rt, payload) {
    const nr = rt.global.get('nr');
    return rt.run('Правка устройств', { payload: { type: 'post', request: 'devicesEdit', payload: { reqId: 'r1', baseVersion: nr.manifest.version, ...payload } } });
  }
  const written = (res) => JSON.parse(res.result[1].payload);
  const answer = (res) => res.result[2].payload;

  test('добавление: резервная копия прежнего текста, запись файла, ответ серверу', () => {
    const rt = loaded();
    rt.global.get('nr').raw = 'прежний текст';
    const res = edit(rt, { action: 'add', device: NEW });
    expect(res.result[0]).toEqual({ filename: '/home/webApp/nodered/devices.backup-1.json', payload: 'прежний текст' });
    expect(res.result[1].filename).toBe('/home/webApp/nodered/devices.json');
    expect(written(res).devices.map((d) => d.id)).toContain('th_bath');
    expect(written(res).dID).toBe('igumen');
    expect(answer(res)).toEqual({ type: 'init', request: 'devicesEditResult',
      payload: expect.objectContaining({ reqId: 'r1', ok: true, action: 'add', backup: 1 }) });
  });

  test('изменение с переименованием, удаление, комнаты', () => {
    const changed = written(edit(loaded(), { action: 'edit', id: 'th_living', device: { ...EXAMPLE.devices[0], id: 'th_hall', title: 'Холл' } }));
    expect(changed.devices[0]).toMatchObject({ id: 'th_hall', title: 'Холл' });
    expect(written(edit(loaded(), { action: 'delete', id: 'tasmota_pump' })).devices.map((d) => d.id)).not.toContain('tasmota_pump');
    const rooms = { ...EXAMPLE.rooms, room03: { title: 'Гараж', group: 'Двор' } };
    expect(written(edit(loaded(), { action: 'rooms', rooms })).rooms.room03).toEqual({ title: 'Гараж', group: 'Двор' });
  });

  test('отказы: другая версия, ошибки правки, повтор id, нет устройства — файл не пишется', () => {
    const rt = loaded();
    const stale = rt.run('Правка устройств', { payload: { payload: { reqId: 'r', action: 'delete', id: 'th_living', baseVersion: 'old' } } });
    expect(stale.result.slice(0, 2)).toEqual([null, null]);
    expect(answer(stale).payload).toMatchObject({ ok: false, code: 'CONFLICT' });

    const bad = edit(loaded(), { action: 'add', device: { id: 'x', topic: 'x/y', room: 'room9', points: [{ item_name: 'dT1', deadbnad: 1 }] } });
    expect(bad.result[1]).toBeNull();
    expect(answer(bad).payload).toMatchObject({ ok: false, code: 'INVALID' });
    expect(answer(bad).payload.warnings).toEqual([
      'устройство x, точка dT1: неизвестное поле deadbnad — не используется (опечатка?)',
      'устройство x, точка dT1: комнаты room9 нет в rooms — на сервере она появится как «Комната-room9»',
    ]);
    expect(answer(edit(loaded(), { action: 'add', device: { ...NEW, id: 'th_living' } })).payload.code).toBe('EXISTS');
    expect(answer(edit(loaded(), { action: 'edit', id: 'nope', device: NEW })).payload.code).toBe('NOT_FOUND');
    expect(answer(edit(loaded(), { action: 'edit', id: 'th_living', device: { ...NEW, id: 'relay_lamp' } })).payload.code).toBe('EXISTS');
    expect(answer(edit(loaded(), { action: 'rooms', rooms: { room01: { title: 'Только одна' } } })).payload.code).toBe('INVALID'); // точки в room02
    expect(answer(edit(loaded(), { action: 'drop' })).payload.code).toBe('BAD_REQUEST');
  });

  test('пока правка записывается и перечитывается — следующая отклоняется; резервные копии по кругу', () => {
    const rt = loaded();
    expect(answer(edit(rt, { action: 'add', device: NEW })).payload.ok).toBe(true);
    expect(answer(edit(rt, { action: 'delete', id: 'th_living' })).payload.code).toBe('BUSY');
    const tab = rt.flowOf('1. Инициализация');
    const slots = [];
    for (let i = 0; i < 6; i++) {
      tab.set('editPendingAt', 0);
      slots.push(edit(rt, { action: 'add', device: { ...NEW, id: `d${i}` } }).result[0].filename.match(/backup-(\d)/)[1]);
    }
    expect(slots).toEqual(['2', '3', '4', '5', '1', '2']);
  });

  test('сервер → «Правка устройств»: пятый выход разбора сообщений', () => {
    const rt = loaded();
    const m = { type: 'post', request: 'devicesEdit', name: 'igumen', payload: { action: 'delete' } };
    const r = rt.run('Разбор сообщений сервера', { payload: JSON.stringify(m) }).result;
    expect(r.slice(0, 4)).toEqual([null, null, null, null]);
    expect(r[4].payload).toEqual(m);
    expect(rt.run('Разбор сообщений сервера', { payload: JSON.stringify({ ...m, name: 'other' }) }).result).toBeNull();
  });

  test('проводка: запись devices.json → перечитывание файла; ответ — на сервер', () => {
    const tab1 = flows.find((t) => t.label === '1. Инициализация').id;
    const node = (name) => flows.find((n) => n.name === name && n.z === tab1);
    expect(node('Запись devices.json').wires).toEqual([[node('Путь к файлу').id]]);
    const out = node('→ В сервер');
    expect(out.links.map((l) => byId.get(l).name)).toEqual(['В сервер']);
  });
});

describe('Коммуникации: MQTT', () => {
  test('подписки: снять все и подписаться на топики конфигурации', () => {
    const { run, summary, flowOf } = loaded();
    const { result } = run('Подписки и регистрация', { payload: summary });
    expect(result[0][0]).toEqual({ action: 'unsubscribe', topic: true });
    expect(result[0][1]).toEqual({ action: 'subscribe', topic: summary.topics });
    expect(result[1]).toBeNull(); // нет связи с сервером — init_ws позже
    flowOf('3. Коммуникации').set('wsOnline', true);
    const [init, devices] = run('Подписки и регистрация', { payload: summary }).result[1];
    expect(init.payload).toMatchObject({ type: 'init', request: 'init_ws' });
    expect(devices.payload).toMatchObject({ type: 'init', request: 'devices' });
    expect(devices.payload.payload.devices).toHaveLength(4);
  });

  test('предобработка: только известные топики, разбор payload, лимит размера', () => {
    const { run } = loaded({ dID: 'd1', devices: [
      { id: 'a', topic: 'x/a', room: 'r', points: [{ item_name: 'dT1' }] },
      { id: 'w', topic: 'x/+/state', room: 'r', points: [{ item_name: 'dT2' }] },
    ] });
    expect(pre(run('Предобработка MQTT', { topic: 'x/zzz', payload: '1' }).result)).toBeNull();
    expect(pre(run('Предобработка MQTT', { topic: 'x/a', payload: Buffer.from(' 21.5 ') }).result))
      .toMatchObject({ payload: 21.5, keys: ['sensors|r|dT1'] });
    expect(pre(run('Предобработка MQTT', { topic: 'x/a', payload: '{"t":1}' }).result).payload).toEqual({ t: 1 });
    expect(pre(run('Предобработка MQTT', { topic: 'x/a', payload: 'ON' }).result).payload).toBe('ON');
    expect(pre(run('Предобработка MQTT', { topic: 'x/q/state', payload: 'true' }).result)).toMatchObject({ payload: true, keys: ['sensors|r|dT2'] });
    const big = run('Предобработка MQTT', { topic: 'x/a', payload: 'a'.repeat(70000) });
    expect(big.result).toBeNull();
    expect(big.node.warn).toHaveBeenCalled();
    expect(pre(run('Предобработка MQTT', { topic: 'x/a', payload: '{bad' }).result)).toBeNull();
  });
});

describe('Устройства: нормализация', () => {
  const mqttMsg = (rt, topic, payload) => pre(rt.run('Предобработка MQTT', { topic, payload: JSON.stringify(payload) }).result);

  test('датчик Zigbee2MQTT → post в формате сервера', () => {
    const rt = loaded();
    const out = posts(rt.run('Нормализация', mqttMsg(rt, 'zigbee2mqtt/th_living', { temperature: 21.46, humidity: 40.2, battery: 99, linkquality: 80 })).result);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({
      type: 'post', request: 'sensors', name: 'igumen',
      payload: { room: 'room01', item_name: 'dTemp01', item_value: 21.5, item_type: 'num', title: 'Гостиная', group: '1 этаж' },
    });
    expect(rt.flowOf('2. Устройства').get('state').seen.th_living).toBeGreaterThan(0);
  });

  test('deadband и republishSec', () => {
    const rt = loaded();
    const send = (t) => posts(rt.run('Нормализация', mqttMsg(rt, 'zigbee2mqtt/th_living', { temperature: t })).result);
    expect(send(21.0)).toHaveLength(1);
    expect(send(21.1)).toHaveLength(0);   // < deadband 0.2
    expect(send(21.3)).toHaveLength(1);
    rt.flowOf('2. Устройства').get('state').last['sensors|room01|dTemp01'].ts -= 301000;
    expect(send(21.3)).toHaveLength(1);   // прошло republishSec
  });

  test('bool с map, вложенный path, scale/offset', () => {
    const rt = loaded({ dID: 'd1', devices: [{ id: 'a', topic: 't', room: 'r', points: [
      { path: 'state', request: 'system', item_name: 'aLamp01', type: 'bool', map: { ON: true, OFF: false } },
      { path: 'a.b.0', item_name: 'dT1', scale: 0.1, offset: -1, decimals: 1 },
      { path: 'mode', request: 'system', item_name: 'dMode01', type: 'str' },
      { path: 'x', item_name: 'dX1' },
    ] }] });
    const out = posts(rt.run('Нормализация', mqttMsg(rt, 't', { state: 'ON', a: { b: [215] }, mode: 'heat', x: 'n/a' })).result);
    expect(out.map((p) => [p.payload.item_name, p.payload.item_value, p.payload.item_type])).toEqual([
      ['aLamp01', true, 'bool'], ['dT1', 20.5, 'num'], ['dMode01', 'heat', 'str'],
    ]);
    expect(out[0].payload.title).toBeUndefined(); // комнаты нет в rooms
  });
});

describe('Устройства: команды сервера', () => {
  const cmd = (request, payload, name = 'igumen') => ({ payload: { type: 'post', request, name, payload } });

  test('уставка ON/OFF (пара aLamp01 ↔ sLamp01) → поле устройства, обратный map', () => {
    const rt = loaded();
    const { result } = rt.run('Команда → устройство', cmd('setpoints', { room: 'room01', key: 'Lamp', setKey: 'sLamp01', value: true }));
    expect(result).toEqual([{ topic: 'zigbee2mqtt/relay_lamp/set', payload: { state: 'ON' }, qos: 1, retain: false }, null]);
    expect(rt.run('Команда → устройство', cmd('setpoints', { room: 'room01', setKey: 'sLamp01', value: 'OFF' })).result[0].payload).toEqual({ state: 'OFF' });
    expect(rt.run('Команда → устройство', cmd('system', { room: 'room01', item_name: 'aLamp01', value: true })).result).toBeNull(); // датчик — без set
  });

  test('реле: состояние уходит и в датчик, и в уставку', () => {
    const rt = loaded();
    const msg = pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/relay_lamp', payload: '{"state":"ON"}' }).result);
    expect(posts(rt.run('Нормализация', msg).result).map((p) => [p.request, p.payload.item_name, p.payload.item_value]))
      .toEqual([['sensors', 'aLamp01', true], ['setpoints', 'sLamp01', true]]);
  });

  test('setpoints: setKey, key, room массивом; min/max', () => {
    const rt = loaded();
    const a = rt.run('Команда → устройство', cmd('setpoints', { room: ['room02'], key: 'Temp', setKey: 'sTemp02', value: 22.5 })).result;
    expect(a[0]).toMatchObject({ topic: 'zigbee2mqtt/trv_boiler/set', payload: { current_heating_setpoint: 22.5 } });
    expect(rt.run('Команда → устройство', cmd('setpoints', { room: 'room02', key: 'Temp02', value: 20 })).result[0].payload)
      .toEqual({ current_heating_setpoint: 20 });
    const out = rt.run('Команда → устройство', cmd('setpoints', { room: 'room02', setKey: 'sTemp02', value: 31 }));
    expect(out.result).toBeNull();
    expect(out.node.warn).toHaveBeenCalledWith(expect.stringContaining('вне диапазона'));
  });

  test('set.map и topic без поля (Tasmota)', () => {
    const rt = loaded();
    expect(rt.run('Команда → устройство', cmd('system', { room: 'room02', item_name: 'aPump01', value: false })).result[0])
      .toMatchObject({ topic: 'cmnd/pump/POWER', payload: 'OFF' });
  });

  test('чужие точки, без set, чужой тип и некорректное значение пропускаются', () => {
    const rt = loaded();
    expect(rt.run('Команда → устройство', cmd('system', { room: 'room09', item_name: 'aLamp01', value: true })).result).toBeNull();
    expect(rt.run('Команда → устройство', cmd('addschedules', { room: 'room01' })).result).toBeNull();
    const ro = rt.run('Команда → устройство', cmd('system', { room: 'room01', item_name: 'dConnect01', value: true }));
    expect(ro.result).toBeNull();
    const noSet = rt.run('Команда → устройство', cmd('sensors', { room: 'room01', item_name: 'dTemp01', value: 1 }));
    expect(noSet.result).toBeNull();
    const badBool = rt.run('Команда → устройство', cmd('setpoints', { room: 'room01', setKey: 'sLamp01', value: 'maybe' }));
    expect(badBool.result).toBeNull();
    expect(badBool.node.warn).toHaveBeenCalled();
  });

  test('set.echo и обратный пересчёт scale/offset', () => {
    const rt = loaded({ dID: 'd1', devices: [{ id: 'a', topic: 't', room: 'r', points: [
      { request: 'setpoints', item_name: 'sTemp01', scale: 0.1, offset: 0, set: { topic: 'cmd/t', echo: true, qos: 0, retain: true } },
    ] }] });
    const [mq, echo] = rt.run('Команда → устройство', cmd('setpoints', { room: 'r', setKey: 'sTemp01', value: 21.5 }, 'd1')).result;
    expect(mq).toEqual({ topic: 'cmd/t', payload: 215, qos: 0, retain: true });
    expect(echo.payload.payload).toMatchObject({ item_name: 'sTemp01', item_value: 21.5 });
    expect(rt.flowOf('2. Устройства').get('state').last['setpoints|r|sTemp01'].value).toBe(21.5);
  });
});

describe('Устройства: опрос, связь, переотправка', () => {
  test('poll раз в intervalSec', () => {
    const rt = loaded();
    const first = rt.run('Опрос и связь', {}).result;
    expect(first[0]).toEqual([{ topic: 'zigbee2mqtt/relay_lamp/get', payload: { state: '' }, qos: 0, retain: false }]);
    const second = rt.run('Опрос и связь', {}).result;
    expect(second === null || second[0] === null).toBe(true);
  });

  test('до первых данных — «ждём данные», а не «на связи»; connectItem не отправляется', () => {
    const rt = loaded();
    const dump = () => rt.run('Сводка по устройствам', {}).result.payload.map((d) => d.online);
    const r = rt.run('Опрос и связь', {});
    expect(r.result[1]).toBeNull();
    expect(r.node.status).toHaveBeenLastCalledWith(expect.objectContaining({ fill: 'yellow', text: 'на связи: 0 из 4, ждём данные: 4' }));
    expect(dump()).toEqual(Array(4).fill('ждём данные'));

    rt.run('Нормализация', pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/th_living', payload: '{"temperature":20}' }).result));
    const up = rt.run('Опрос и связь', {});
    expect(up.result[1][0].payload.payload).toMatchObject({ item_name: 'dConnect01', item_value: true });
    expect(up.result[2]).toBeNull(); // первое появление — не «восстановлена»
    expect(up.node.status).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'на связи: 1 из 4, ждём данные: 3' }));
    expect(dump()[0]).toBe(true);
  });

  test('нет связи → оповещение и connectItem false; данные снова → «восстановлена» и true', () => {
    const rt = loaded();
    const st = () => rt.flowOf('2. Устройства').get('state');
    rt.run('Опрос и связь', {});
    st().startedAt -= 3601000; // th_living: timeoutSec 3600
    const down = rt.run('Опрос и связь', {}).result;
    expect(down[2].map((m) => m.payload.message)).toEqual(expect.arrayContaining(['Нет связи с устройством «Датчик Гостиная»']));
    expect(down[1].map((m) => m.payload.payload)).toEqual([expect.objectContaining({ item_name: 'dConnect01', item_value: false })]);
    expect(rt.run('Опрос и связь', {}).result).toBeNull(); // повторно не оповещает

    rt.run('Нормализация', pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/th_living', payload: '{"temperature":20}' }).result));
    const up = rt.run('Опрос и связь', {}).result;
    expect(up[2][0].payload).toMatchObject({ severity: 'ok', message: 'Связь с устройством «Датчик Гостиная» восстановлена' });
    expect(up[1][0].payload.payload).toMatchObject({ item_name: 'dConnect01', item_value: true });
  });

  test('оповещение → message/notify с проверкой полей', () => {
    const { run } = loaded();
    expect(run('Оповещение → сервер', { payload: { message: ' Протечка ', severity: 'alarm', level: 2, title: 'Т', extra: 1 } }).result.payload)
      .toEqual({ type: 'message', request: 'notify', payload: { message: 'Протечка', severity: 'alarm', level: 2, title: 'Т' } });
    expect(run('Оповещение → сервер', { payload: 'текст' }).result.payload.payload).toEqual({ message: 'текст', severity: 'info', level: 1 });
    expect(run('Оповещение → сервер', { payload: { message: ' ', severity: 'x' } }).result).toBeNull();
  });

  test('переотправка последних значений и сброс при новой конфигурации', () => {
    const rt = loaded();
    rt.run('Нормализация', pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/th_living', payload: '{"temperature":20,"humidity":50}' }).result));
    rt.run('Опрос и связь', {});
    const out = posts(rt.run('Последние значения', {}).result);
    expect(out.map((p) => p.payload.item_name)).toEqual(['dTemp01', 'dHum01', 'dConnect01']);
    // перечитали тот же файл — значения и связь сохраняются
    rt.run('Сброс состояния', {});
    expect(posts(rt.run('Последние значения', {}).result).map((p) => p.payload.item_name)).toEqual(['dTemp01', 'dHum01', 'dConnect01']);
    // в новой конфигурации устройства нет — его значения забыты
    rt.run('Разбор конфигурации', { payload: JSON.stringify({ dID: 'igumen', devices: [{ id: 'x', topic: 'x/y', room: 'room01', points: [{ item_name: 'dX01' }] }] }) });
    rt.run('Сброс состояния', {});
    expect(rt.run('Последние значения', {}).result).toBeNull();
    expect(rt.flowOf('2. Устройства').get('state').seen).toEqual({});
  });

  test('сводка по устройствам', () => {
    const rt = loaded();
    rt.run('Нормализация', pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/th_living', payload: '{"temperature":20}' }).result));
    const dump = rt.run('Сводка по устройствам', {}).result.payload;
    expect(dump[0]).toMatchObject({ id: 'th_living', values: { dTemp01: 20, dHum01: null } });
    expect(runtime().run('Сводка по устройствам', {}).result.payload).toBe('конфигурация не загружена');
  });
});

describe('Коммуникации: брокер из окружения', () => {
  const connect = (envVars) => runtime(envVars).run('Подключение к MQTT', {});

  test('адрес, порт, логин и пароль из NR_MQTT_*; force — переподключиться', () => {
    const r = connect({ NR_MQTT_HOST: '192.168.1.89', NR_MQTT_PORT: '1884', NR_MQTT_USER: 'nodered', NR_MQTT_PASSWORD: 'p@ss', NR_MQTT_CLIENTID: 'nr1' });
    expect(r.result).toEqual({ action: 'connect', broker: { broker: '192.168.1.89', port: 1884, force: true, username: 'nodered', password: 'p@ss', clientid: 'nr1' } });
    expect(r.node.status).toHaveBeenLastCalledWith(expect.objectContaining({ text: '192.168.1.89:1884, nodered' }));
    expect(JSON.stringify(r.node.status.mock.calls)).not.toContain('p@ss'); // пароль не в статусе
  });

  test('по умолчанию 127.0.0.1:1883, без логина (останется логин из узла брокера); неверный порт — ошибка', () => {
    expect(connect({}).result).toEqual({ action: 'connect', broker: { broker: '127.0.0.1', port: 1883, force: true } });
    const bad = connect({ NR_MQTT_PORT: 'abc' });
    expect(bad.result).toBeNull();
    expect(bad.node.error).toHaveBeenCalled();
  });

  test('брокер не подключается сам; команда подключения идёт в «MQTT вход» при старте', () => {
    expect(flows.find((n) => n.type === 'mqtt-broker').autoConnect).toBe(false);
    const fnNode = flows.find((n) => n.type === 'function' && n.name === 'Подключение к MQTT');
    expect(byId.get(fnNode.wires[0][0]).type).toBe('mqtt in');
    expect(flows.find((n) => n.type === 'inject' && n.name === 'Старт MQTT')).toMatchObject({ once: true, wires: [[fnNode.id]] });
  });
});

describe('Коммуникации: переподписка MQTT', () => {
  test('подключение «MQTT вход» → снять все подписки и подписаться на топики конфигурации; только по фронту', () => {
    const rt = loaded();
    const status = (fill) => rt.run('Переподписка MQTT', { status: { fill, text: 'x' } }).result;
    const r = status('green');
    expect(r[0]).toEqual([
      { action: 'unsubscribe', topic: true },
      { action: 'subscribe', topic: rt.global.get('nr').topics },
    ]);
    expect(status('green')).toBeNull();   // уже подключены
    expect(status('red')).toBeNull();     // обрыв
    expect(status('green')[0]).toHaveLength(2); // снова подключились — подписки заново
    expect(runtime().run('Переподписка MQTT', { status: { fill: 'green' } }).result).toBeNull(); // нет конфигурации
  });

  test('узел status смотрит на «MQTT вход» и ведёт в него же', () => {
    const mqttIn = flows.find((n) => n.type === 'mqtt in');
    const st = flows.find((n) => n.type === 'status' && n.name === 'Связь с MQTT');
    expect(st.scope).toEqual([mqttIn.id]);
    expect(byId.get(st.wires[0][0]).wires[0]).toEqual([mqttIn.id]);
  });
});

describe('Коммуникации: сервер', () => {
  test('разбор входящих: команды, Telegram, прочее; чужой dID и плохой JSON отбрасываются', () => {
    const { run } = loaded();
    const m = (o) => run('Разбор сообщений сервера', { payload: JSON.stringify(o) }).result;
    expect(m({ type: 'post', request: 'system', name: 'igumen', payload: {} })[0].topic).toBe('post/system');
    expect(m({ type: 'post', request: 'setpoints', name: 'igumen', payload: {} })[0]).not.toBeNull();
    expect(m({ type: 'message', request: 'telegramIn', name: 'igumen', payload: {} })[1]).not.toBeNull();
    expect(m({ type: 'post', request: 'addschedules', name: 'igumen', payload: {} })[2]).not.toBeNull();
    expect(m({ type: 'post', request: 'system', name: 'other', payload: {} })).toBeNull();
    const bad = run('Разбор сообщений сервера', { payload: 'not json' });
    expect(bad.result).toBeNull();
    expect(bad.node.warn).toHaveBeenCalled();
  });

  test('выход на сервер: без связи — пропуск, со связью — JSON с name = dID', () => {
    const rt = loaded();
    const msg = { payload: { type: 'post', request: 'sensors', name: 'evil', payload: { room: 'r' } } };
    expect(rt.run('Проверка → сервер', msg).result).toBeNull();
    rt.flowOf('3. Коммуникации').set('wsOnline', true);
    expect(JSON.parse(rt.run('Проверка → сервер', msg).result.payload)).toEqual({ ...msg.payload, name: 'igumen' });
    expect(rt.run('Проверка → сервер', { payload: { type: 'auth', request: 'login' } }).result).toBeNull();
    expect(rt.flowOf('3. Коммуникации').get('wsStats')).toEqual({ sent: 1, dropped: 1 });
  });

  test('подключение к серверу: init_ws и переотправка только по фронту', () => {
    const rt = loaded();
    const status = (fill) => rt.run('Подключение к серверу', { status: { fill, text: 'x' } }).result;
    const up = status('green');
    expect(up[0][0].payload).toEqual({ type: 'init', request: 'init_ws', payload: { source: 'nodered', version: require('../package.json').appVersion } });
    expect(up[0][1].payload).toMatchObject({ type: 'init', request: 'devices', payload: { version: expect.any(String) } });
    expect(up[1]).toEqual({ topic: 'resend' });
    expect(status('green')).toBeNull();
    expect(status('red')).toBeNull();
    expect(rt.flowOf('3. Коммуникации').get('wsOnline')).toBe(false);
    expect(status('green')).not.toBeNull();
    expect(runtime().run('Подключение к серверу', { status: { fill: 'green' } }).result).toBeNull(); // без конфигурации
  });
});

describe('Поиск устройств', () => {
  const BRIDGE = [
    { ieee_address: '0x00', type: 'Coordinator', friendly_name: 'Coordinator' },
    { ieee_address: '0x01', type: 'EndDevice', friendly_name: 'th_bed', interview_completed: true, supported: true,
      definition: { model: 'WSDCGQ11LM', vendor: 'Aqara', description: 'Temperature and humidity sensor', exposes: [
        { type: 'numeric', property: 'temperature', access: 1, unit: '°C' },
        { type: 'numeric', property: 'humidity', access: 1, unit: '%' },
        { type: 'numeric', property: 'linkquality', access: 1 },
      ] } },
    { ieee_address: '0x02', type: 'Router', friendly_name: 'lamp_hall', definition: { model: 'X', vendor: 'IKEA', exposes: [
      { type: 'light', features: [
        { type: 'binary', property: 'state', access: 7, value_on: 'ON', value_off: 'OFF' },
        { type: 'numeric', property: 'brightness', access: 7, value_min: 0, value_max: 254 },
      ] },
    ] } },
  ];
  let clock;
  beforeEach(() => { clock = 1_000_000; jest.spyOn(Date, 'now').mockImplementation(() => clock); });
  afterEach(() => jest.restoreAllMocks());

  const start = (rt, extra = {}) => rt.run('Поиск: управление', { payload: { type: 'post', request: 'devicesScan', payload: { reqId: 's1', action: 'start', durationSec: 30, ...extra } } });
  const mqtt = (rt, topic, payload, retain = false) => {
    const r = rt.run('Предобработка MQTT', { topic, payload: typeof payload === 'string' ? payload : JSON.stringify(payload), retain }).result;
    if (r && r[1]) rt.run('Поиск: сбор', r[1]);
    return r;
  };
  const tick = (rt) => rt.run('Поиск: управление', { topic: 'tick' }).result;

  test('команда сервера post/devicesScan — на выход 6 «Разбора сообщений сервера»', () => {
    const { run } = loaded();
    const r = run('Разбор сообщений сервера', { payload: JSON.stringify({ type: 'post', request: 'devicesScan', name: 'igumen', payload: { action: 'start' } }) }).result;
    expect(r.map((x) => (x ? 1 : 0))).toEqual([0, 0, 0, 0, 0, 1, 0]);
  });

  test('старт: подписка на # вместе с топиками устройств, ход — на сервер', () => {
    const rt = loaded();
    const [subs, report] = start(rt).result;
    expect(subs[0]).toEqual({ action: 'unsubscribe', topic: true });
    expect(subs[1].topic).toEqual([...rt.summary.topics, '#']);
    expect(report.payload).toMatchObject({ type: 'init', request: 'devicesScan', payload: { reqId: 's1', state: 'running', durationSec: 30, patterns: ['#'] } });
    expect(rt.global.get('scanUntil')).toBe(clock + 30000);
    // переподключение к брокеру и перечитывание devices.json во время поиска сохраняют «#»
    rt.flowOf('3. Коммуникации').set('mqttOnline', false);
    const re = rt.run('Переподписка MQTT', { status: { fill: 'green' } }).result;
    expect(re[0][1].topic).toContain('#');
    expect(rt.run('Подписки и регистрация', { payload: rt.summary }).result[0][1].topic).toContain('#');
  });

  test('NR_SCAN_TOPICS, длительность 10…600 с', () => {
    const rt = runtime({ NR_SCAN_TOPICS: 'zigbee2mqtt/#, tele/+/SENSOR' });
    rt.run('Разбор конфигурации', { payload: JSON.stringify(EXAMPLE) });
    const [, report] = rt.run('Поиск: управление', { payload: { payload: { action: 'start', durationSec: 5000 } } }).result;
    expect(report.payload.payload).toMatchObject({ patterns: ['zigbee2mqtt/#', 'tele/+/SENSOR'], durationSec: 600 });
  });

  test('сбор: устройства zigbee2mqtt, незнакомые топики с полями; служебные и известные — нет', () => {
    const rt = loaded();
    start(rt);
    expect(pre(mqtt(rt, 'zigbee2mqtt/th_living', { temperature: 21 }))).toMatchObject({ keys: expect.any(Array) }); // известный — как раньше
    mqtt(rt, 'zigbee2mqtt/bridge/devices', BRIDGE, true);
    mqtt(rt, 'zigbee2mqtt/th_bed', { temperature: 19.5, humidity: 51, battery: 100, last_seen: 'x'.repeat(60) });
    mqtt(rt, 'zigbee2mqtt/th_bed', { temperature: 19.6, humidity: 51 });
    mqtt(rt, 'tele/boiler/SENSOR', { Time: 't', ENERGY: { Power: 12, Voltage: 230 } });
    mqtt(rt, 'stat/boiler/POWER', 'ON');
    mqtt(rt, 'zigbee2mqtt/lamp_hall/set', { state: 'ON' });
    mqtt(rt, 'zigbee2mqtt/lamp_hall/availability', 'online');
    mqtt(rt, '$SYS/broker/uptime', '1');
    const scan = rt.flowOf('5. Поиск устройств').get('scan');
    expect(scan.zigbee.base).toBe('zigbee2mqtt');
    expect(scan.zigbee.devices.map((d) => d.name)).toEqual(['th_bed', 'lamp_hall']);
    expect(scan.zigbee.devices[0]).toMatchObject({ model: 'WSDCGQ11LM', vendor: 'Aqara', supported: true, interviewed: true });
    expect(scan.zigbee.devices[1].exposes).toEqual([
      { property: 'state', type: 'binary', access: 7, group: 'light', value_on: 'ON', value_off: 'OFF' },
      { property: 'brightness', type: 'numeric', access: 7, group: 'light', value_min: 0, value_max: 254 },
    ]);
    expect(Object.keys(scan.topics).sort()).toEqual(['stat/boiler/POWER', 'tele/boiler/SENSOR', 'zigbee2mqtt/th_bed']);
    expect(scan.topics['zigbee2mqtt/th_bed'].count).toBe(2);
    expect(scan.topics['zigbee2mqtt/th_bed'].fields).toEqual([
      { path: 'temperature', kind: 'number', value: 19.6 }, { path: 'humidity', kind: 'number', value: 51 },
    ]);
    expect(scan.topics['tele/boiler/SENSOR'].fields).toContainEqual({ path: 'ENERGY.Power', kind: 'number', value: 12 });
    expect(scan.topics['stat/boiler/POWER']).toMatchObject({ kind: 'string', value: 'ON' });
  });

  test('ход раз в 3 с при изменениях; по окончании — подписки без #, итог «done»', () => {
    const rt = loaded();
    start(rt);
    mqtt(rt, 'tele/boiler/SENSOR', { ENERGY: { Power: 12 } });
    clock += 1000;
    expect(tick(rt)).toBeNull();
    clock += 2500;
    const [, progress] = tick(rt);
    expect(progress.payload.payload).toMatchObject({ state: 'running', messages: 1 });
    expect(progress.payload.payload.topics[0].topic).toBe('tele/boiler/SENSOR');
    clock += 3000;
    expect(tick(rt)).toBeNull(); // нового нет
    clock += 30000;
    const [subs, done] = tick(rt);
    expect(subs[1].topic).toEqual(rt.summary.topics);
    expect(done.payload.payload.state).toBe('done');
    expect(rt.global.get('scanUntil')).toBe(0);
    expect(pre(mqtt(rt, 'tele/other/SENSOR', { a: 1 }))).toBeNull(); // поиск закончен — незнакомые снова отбрасываются
  });

  test('стоп и повторный старт', () => {
    const rt = loaded();
    start(rt);
    mqtt(rt, 'tele/boiler/SENSOR', { ENERGY: { Power: 12 } });
    const [subs, stopped] = rt.run('Поиск: управление', { payload: { payload: { action: 'stop' } } }).result;
    expect(subs[1].topic).not.toContain('#');
    expect(stopped.payload.payload).toMatchObject({ state: 'stopped' });
    expect(stopped.payload.payload.topics).toHaveLength(1);
    const [, again] = start(rt).result;
    expect(again.payload.payload.topics).toHaveLength(0); // новый поиск — с нуля
  });
});

describe('ИК-передатчик и безопасные значения', () => {
  const AC = {
    dID: 'igumen',
    rooms: { room02: { title: 'Спальня' } },
    devices: [
      { id: 'ac', title: 'Кондиционер', topic: 'zigbee2mqtt/ufo_r11', room: 'room02', ir: true, points: [
        { request: 'system', item_name: 'aAcPower', type: 'bool', ir: { true: 'power_on', false: 'power_off' }, safe: false },
        { request: 'system', item_name: 'aAcMode', type: 'str', ir: { cool: 'mode_cool', heat: 'mode_heat' } },
        { request: 'setpoints', item_name: 'sAcTemp', min: 16, max: 30, ir: 'temp{value}' },
      ] },
      { id: 'pump', topic: 'stat/pump/POWER', room: 'room02', points: [
        { request: 'system', item_name: 'aPump02', type: 'bool', safe: 'OFF', set: { topic: 'cmnd/pump/POWER', map: { true: 'ON', false: 'OFF' } } },
        { item_name: 'dTemp02', safe: 5 },
      ] },
    ],
  };
  let clock;
  beforeEach(() => { clock = 1_000_000; jest.spyOn(Date, 'now').mockImplementation(() => clock); });
  afterEach(() => jest.restoreAllMocks());

  const cmd = (request, payload) => ({ payload: { type: 'post', request, name: 'igumen', payload } });
  const ir = (rt, payload) => rt.run('ИК-коды', cmd('devicesIr', { reqId: 'q1', ...payload })).result;

  test('разбор: ИК-точки управляемые, не читаются из MQTT; топик передатчика — для выученного кода; описание с именами кодов', () => {
    const rt = loaded(AC);
    const nr = rt.global.get('nr');
    expect(nr.byTopic['zigbee2mqtt/ufo_r11']).toEqual(['ir|ac']);
    expect(nr.points['system|room02|aAcPower'].set).toEqual({ topic: 'zigbee2mqtt/ufo_r11/set', field: 'ir_code_to_send', map: null, qos: 1, retain: false, echo: true });
    expect(nr.safeAfterMs).toBe(300000);
    const dev = nr.manifest.devices[0];
    expect(dev.ir).toBe(true);
    expect(dev.points[0]).toMatchObject({ writable: true, ir: ['power_on', 'power_off'], safe: false });
    expect(dev.points[2].ir).toHaveLength(15);
    expect(dev.points[2].ir[0]).toBe('temp16');
    expect(nr.manifest.devices[1].points[0].safe).toBe(false);
    // safe у датчика (без записи) — замечание
    expect(rt.summary.warnings).toEqual([expect.stringMatching(/dTemp02: safe только для управляемой точки/)]);
  });

  test('разбор: ошибки ir', () => {
    const rt = loaded({ dID: 'igumen', rooms: { r: {} }, devices: [
      { id: 'x', topic: 'x', room: 'r', points: [{ item_name: 'aX', request: 'system', ir: { on: 'a' } }] },
      { id: 'y', topic: 'y', room: 'r', ir: true, points: [
        { item_name: 'aY', request: 'system', type: 'bool', ir: { true: 'bad name' } },
        { item_name: 'sY', request: 'setpoints', type: 'bool', ir: 't{value}' },
        { item_name: 'sZ', request: 'setpoints', type: 'num', min: 0, max: 5, safe: 9, set: true },
      ] },
      { id: 'z', topic: 'z/+', room: 'r', ir: { learned: 'code' }, points: [{ item_name: 'dZ' }] },
    ] });
    const w = rt.summary.warnings.join('\n');
    expect(w).toMatch(/aX: ir у точки, но устройство не ИК-передатчик/);
    expect(w).toMatch(/aY: имя ИК-кода/);
    expect(w).toMatch(/sY: ir-шаблон — для числа/);
    expect(w).toMatch(/sZ: safe 9 не подходит точке \(num, 0..5\)/);
    expect(w).toMatch(/устройство z: у ИК-передатчика нельзя \+ и #/);
  });

  test('обучение: команда learn → передатчик в режим обучения; выученный код — в файл, ответ — на сервер', () => {
    const rt = loaded(AC);
    rt.run('ИК-коды', { topic: 'irFile', error: { message: 'ENOENT' } });
    const [mq, wait] = ir(rt, { action: 'learn', device: 'ac', code: 'power_on' });
    expect(mq).toEqual({ topic: 'zigbee2mqtt/ufo_r11/set', payload: { learn_ir_code: true }, qos: 1, retain: false });
    expect(wait.payload).toEqual({ type: 'init', request: 'devicesIr', payload: {
      reqId: 'q1', action: 'learn', device: 'ac', code: 'power_on', state: 'waiting', until: new Date(clock + 60000).toISOString(), codes: { ac: [] } } });
    // чужое сообщение без кода — ничего
    expect(rt.run('ИК-коды', pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/ufo_r11', payload: '{"linkquality":90}' }).result)).result).toBeNull();
    const data = pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/ufo_r11', payload: '{"learned_ir_code":"CODE-ON"}' }).result);
    expect(rt.run('Нормализация', data).result).toEqual([null, null]); // точки передатчика не читаются
    const [, saved, file] = rt.run('ИК-коды', data).result;
    expect(saved.payload.payload).toMatchObject({ state: 'saved', code: 'power_on', codes: { ac: ['power_on'] } });
    expect(file.filename).toBe('/home/webApp/nodered/ir_codes.json');
    expect(JSON.parse(file.payload)).toEqual({ ac: { power_on: 'CODE-ON' } });
    expect(rt.global.get('irCodes')).toEqual({ ac: { power_on: 'CODE-ON' } });
    // ожидания больше нет: повторный код не записывается
    expect(rt.run('ИК-коды', data).result).toBeNull();
  });

  test('обучение: нет кода за learnTimeoutSec — timeout; отмена; send и delete; ошибки', () => {
    const rt = loaded(AC);
    rt.run('ИК-коды', { topic: 'irFile', payload: JSON.stringify({ ac: { power_on: 'C1', temp22: 'C22' } }) });
    ir(rt, { action: 'learn', device: 'ac', code: 'power_off' });
    expect(rt.run('ИК-коды', { topic: 'tick' }).result).toBeNull();
    clock += 61000;
    const [, timeout] = rt.run('ИК-коды', { topic: 'tick' }).result;
    expect(timeout.payload.payload).toMatchObject({ state: 'timeout', code: 'power_off', error: expect.stringMatching(/Код не получен/) });
    ir(rt, { action: 'learn', device: 'ac', code: 'power_off' });
    expect(ir(rt, { action: 'cancel', device: 'ac' })[1].payload.payload.state).toBe('cancelled');
    expect(rt.flowOf('2. Устройства').get('irPending')).toBeNull();

    const [mq, sent] = ir(rt, { action: 'send', device: 'ac', code: 'temp22' });
    expect(mq.payload).toEqual({ ir_code_to_send: 'C22' });
    expect(sent.payload.payload.state).toBe('sent');
    const [, del, file] = ir(rt, { action: 'delete', device: 'ac', code: 'temp22' });
    expect(del.payload.payload).toMatchObject({ state: 'deleted', codes: { ac: ['power_on'] } });
    expect(JSON.parse(file.payload)).toEqual({ ac: { power_on: 'C1' } });
    expect(ir(rt, { action: 'list' })[1].payload.payload).toMatchObject({ state: 'list', codes: { ac: ['power_on'] } });
    expect(ir(rt, { action: 'send', device: 'ac', code: 'temp22' })[1].payload.payload).toMatchObject({ state: 'error', error: 'Код «temp22» не выучен' });
    expect(ir(rt, { action: 'learn', device: 'pump', code: 'x' })[1].payload.payload.error).toMatch(/не ИК-передатчик/);
    expect(ir(rt, { action: 'learn', device: 'ac', code: 'a b' })[1].payload.payload.error).toMatch(/Имя кода/);
  });

  test('сервер → «ИК-коды»: седьмой выход разбора сообщений; проводка вкладки', () => {
    const rt = loaded(AC);
    const r = rt.run('Разбор сообщений сервера', { payload: JSON.stringify({ type: 'post', request: 'devicesIr', name: 'igumen', payload: {} }) }).result;
    expect(r.map((x) => (x ? 1 : 0))).toEqual([0, 0, 0, 0, 0, 0, 1]);
    const node = (name) => flows.find((n) => n.name === name && n.type !== 'link in' && n.type !== 'link out');
    expect(byId.get(node('Разбор сообщений сервера').wires[6][0]).links.map((l) => byId.get(byId.get(l).wires[0][0]).name)).toEqual(['ИК-коды']);
    expect(node('Путь к ИК-кодам').wires[0]).toEqual([node('Чтение ИК-кодов').id]);
    expect(rt.run('Путь к ИК-кодам', {}).result).toMatchObject({ filename: '/home/webApp/nodered/ir_codes.json', topic: 'irFile' });
  });

  test('команда ИК-точке: значение → код; нет кода — пропуск; echo на сервер', () => {
    const rt = loaded(AC);
    rt.run('ИК-коды', { topic: 'irFile', payload: JSON.stringify({ ac: { power_on: 'C-ON', temp22: 'C22', mode_cool: 'C-COOL' } }) });
    const on = rt.run('Команда → устройство', cmd('system', { room: 'room02', item_name: 'aAcPower', value: true }));
    expect(on.result[0]).toEqual({ topic: 'zigbee2mqtt/ufo_r11/set', payload: { ir_code_to_send: 'C-ON' }, qos: 1, retain: false });
    expect(on.result[1].payload.payload).toMatchObject({ item_name: 'aAcPower', item_value: true });
    expect(rt.run('Команда → устройство', cmd('setpoints', { room: 'room02', setKey: 'sAcTemp', value: 22 })).result[0].payload).toEqual({ ir_code_to_send: 'C22' });
    expect(rt.run('Команда → устройство', cmd('system', { room: 'room02', item_name: 'aAcMode', value: 'cool' })).result[0].payload).toEqual({ ir_code_to_send: 'C-COOL' });
    const off = rt.run('Команда → устройство', cmd('system', { room: 'room02', item_name: 'aAcPower', value: false }));
    expect(off.result).toBeNull();
    expect(off.node.warn).toHaveBeenCalledWith(expect.stringMatching(/ИК-код «power_off» не выучен/));
    const half = rt.run('Команда → устройство', cmd('setpoints', { room: 'room02', setKey: 'sAcTemp', value: 22.5 }));
    expect(half.result).toBeNull();
    expect(half.node.warn).toHaveBeenCalledWith(expect.stringMatching(/для значения 22.5 нет ИК-кода/));
  });

  test('безопасные значения: нет связи с сервером safeAfterSec → один раз команды safe; связь вернулась — сброс', () => {
    const rt = loaded(AC);
    const tick = () => rt.run('Опрос и связь', {});
    const safeCmds = (r) => (r.result && r.result[3] ? r.result[3].map((m) => m.payload) : []);
    rt.run('Подключение к серверу', { status: { fill: 'green' } });
    clock += 600000;
    expect(safeCmds(tick())).toEqual([]); // связь есть
    rt.run('Подключение к серверу', { status: { fill: 'red' } });
    clock += 299000;
    expect(safeCmds(tick())).toEqual([]);
    clock += 2000;
    const t = tick();
    expect(safeCmds(t)).toEqual([
      { type: 'post', request: 'system', name: 'igumen', payload: { room: 'room02', item_name: 'aAcPower', setKey: 'aAcPower', value: false, source: 'safe' } },
      { type: 'post', request: 'system', name: 'igumen', payload: { room: 'room02', item_name: 'aPump02', setKey: 'aPump02', value: false, source: 'safe' } },
    ]);
    expect(t.node.warn).toHaveBeenCalledWith(expect.stringMatching(/безопасные значения: aAcPower=false, aPump02=false/));
    expect(t.node.status).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringContaining('сервер недоступен — безопасные значения') }));
    // команда проходит обычный путь «Команда → устройство»
    const [mq] = rt.run('Команда → устройство', { payload: safeCmds(t)[1] }).result;
    expect(mq).toEqual({ topic: 'cmnd/pump/POWER', payload: 'OFF', qos: 1, retain: false });
    // повторно и после перечитывания конфигурации — не отправляются
    expect(safeCmds(tick())).toEqual([]);
    rt.run('Сброс состояния', {});
    expect(safeCmds(tick())).toEqual([]);
    // связь вернулась и снова пропала
    rt.run('Подключение к серверу', { status: { fill: 'green' } });
    tick();
    rt.run('Подключение к серверу', { status: { fill: 'red' } });
    clock += 301000;
    expect(safeCmds(tick())).toHaveLength(2);
  });

  test('безопасные значения: без подключения к серверу с запуска; safeAfterSec 0 — выключено', () => {
    const rt = loaded(AC);
    rt.run('Сброс состояния', {}); // как после загрузки конфигурации: отсчёт с запуска
    clock += 301000;
    expect(rt.run('Опрос и связь', {}).result[3]).toHaveLength(2);
    const off = loaded({ ...AC, defaults: { safeAfterSec: 0 } });
    clock += 1000000;
    const r = off.run('Опрос и связь', {}).result;
    expect(r === null || r[3] === null).toBe(true);
  });

  test('несколько передатчиков: коды у каждого свои; новое обучение отменяет прежнее ожидание', () => {
    const two = { ...AC, devices: [...AC.devices, { id: 'ac2', topic: 'zigbee2mqtt/ufo_hall', room: 'room02', ir: true, points: [
      { request: 'system', item_name: 'aAcPower2', type: 'bool', ir: { true: 'power_on', false: 'power_off' } },
    ] }] };
    const rt = loaded(two);
    rt.run('ИК-коды', { topic: 'irFile', payload: JSON.stringify({ ac: { power_on: 'A-ON' }, ac2: { power_on: 'B-ON' } }) });
    const send = (item) => rt.run('Команда → устройство', cmd('system', { room: 'room02', item_name: item, value: true })).result[0];
    expect(send('aAcPower')).toMatchObject({ topic: 'zigbee2mqtt/ufo_r11/set', payload: { ir_code_to_send: 'A-ON' } });
    expect(send('aAcPower2')).toMatchObject({ topic: 'zigbee2mqtt/ufo_hall/set', payload: { ir_code_to_send: 'B-ON' } });

    ir(rt, { action: 'learn', device: 'ac', code: 'power_off' });
    const [mq, replies] = rt.run('ИК-коды', cmd('devicesIr', { reqId: 'q2', action: 'learn', device: 'ac2', code: 'power_off' })).result;
    expect(mq.topic).toBe('zigbee2mqtt/ufo_hall/set');
    expect(replies.map((m) => [m.payload.payload.device, m.payload.payload.state])).toEqual([['ac', 'cancelled'], ['ac2', 'waiting']]);
    // код от первого передатчика уже не ждём, от второго — сохраняется в его раздел
    expect(rt.run('ИК-коды', pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/ufo_r11', payload: '{"learned_ir_code":"X"}' }).result)).result).toBeNull();
    const [, saved, file] = rt.run('ИК-коды', pre(rt.run('Предобработка MQTT', { topic: 'zigbee2mqtt/ufo_hall', payload: '{"learned_ir_code":"B-OFF"}' }).result)).result;
    expect(saved.payload.payload).toMatchObject({ device: 'ac2', state: 'saved', codes: { ac: ['power_on'], ac2: ['power_off', 'power_on'] } });
    expect(JSON.parse(file.payload)).toEqual({ ac: { power_on: 'A-ON' }, ac2: { power_on: 'B-ON', power_off: 'B-OFF' } });
  });

  test('пример из README и ir_codes.example.json: все коды точек выучены', () => {
    const readme = fs.readFileSync(path.join(__dirname, '../README.md'), 'utf8');
    const dev = JSON.parse(readme.match(/```json\n(\{ "id": "ufo_r11"[\s\S]*?)```/)[1]);
    const rt = loaded({ dID: 'igumen', rooms: { room02: { title: 'Спальня' } }, devices: [dev] });
    expect(rt.summary.warnings).toEqual([]);
    const file = fs.readFileSync(path.join(__dirname, '../ir_codes.example.json'), 'utf8');
    rt.run('ИК-коды', { topic: 'irFile', payload: file });
    const learned = new Set(Object.keys(JSON.parse(file).ufo_r11));
    const needed = rt.global.get('nr').manifest.devices[0].points.flatMap((p) => p.ir);
    expect(needed.filter((c) => !learned.has(c))).toEqual([]);
    const r = rt.run('Команда → устройство', cmd('setpoints', { room: 'room02', setKey: 'sAcTemp', value: 22 })).result;
    expect(r[0]).toMatchObject({ topic: 'zigbee2mqtt/ufo_r11/set', payload: { ir_code_to_send: expect.stringMatching(/^BREjuhF/) } });
  });
});
