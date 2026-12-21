// deviceCatalog: описание устройств от Node-RED → копия, комнаты config-файла, рассылка приложениям
const { createDeviceCatalog, validateManifest, applyRooms } = require('../../services/deviceCatalog');

function fakeStore(files = {}) {
  const data = { ...files };
  const path = (dID, type) => `/d/${dID}${type === 'config' ? '' : `_${type}`}.json`;
  return {
    data,
    writes: [],
    resolveConfigPath: path,
    async readFileIfExists(dID, type) {
      const p = path(dID, type);
      return data[p] ? { data: data[p], filePath: p } : null;
    },
    async readFileSafely(dID, type) {
      const p = path(dID, type);
      if (!data[p]) data[p] = { init: { dID } };
      return { data: data[p], filePath: p };
    },
    async writeFileSafely(p, content) {
      this.writes.push(p);
      data[p] = JSON.parse(content);
    },
  };
}
const log = { logInfoMessage: jest.fn(), logErrorMessage: jest.fn() };
function fakeWs(clients = ['c1']) {
  const sent = [];
  return {
    sent,
    getUserConnections: () => clients.map((clientId) => ({ clientId })),
    sendToConnection: (...args) => { sent.push(args); return true; },
  };
}

const manifest = (over = {}) => ({
  version: 'aaaa0001',
  loadedAt: '2026-12-17T10:00:00.000Z',
  source: 'file',
  warnings: [],
  rooms: { room01: { title: 'Гостиная', group: '1 этаж' }, room02: { title: 'Баня', group: 'Двор' }, room09: { title: 'Пустая' } },
  devices: [
    { id: 'th', title: 'Датчик', topic: 'z/th', room: 'room01', timeoutSec: 30, connectItem: null,
      points: [{ request: 'sensors', room: 'room01', item_name: 'dTemp01', type: 'num', writable: false, min: null, max: null }] },
    { id: 'th2', title: 'Баня', topic: 'z/th2', room: 'room02', timeoutSec: 0, connectItem: null,
      points: [{ request: 'sensors', room: 'room02', item_name: 'dTemp02', type: 'num', writable: false, min: null, max: null }] },
  ],
  ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('validateManifest', () => {
  test('лишние поля отбрасываются, ошибки формата — отказ', () => {
    const { value } = validateManifest({ ...manifest(), extra: 1, devices: [{ ...manifest().devices[0], secret: 'x' }] });
    expect(value.extra).toBeUndefined();
    expect(value.devices[0].secret).toBeUndefined();
    expect(validateManifest({ ...manifest(), version: undefined }).error).toMatch(/version/);
    expect(validateManifest(manifest({ devices: [{ id: 'a', points: [{ request: 'bad', room: 'r', item_name: 'x' }] }] })).error).toBeTruthy();
    expect(validateManifest(manifest({ rooms: { 'bad key': {}, room01: { title: 'ok' } } })).value.rooms).toEqual({ room01: { title: 'ok', group: '' } });
  });
});

describe('applyRooms', () => {
  test('создаёт комнаты с точками, обновляет названия и группы, пустые не создаёт', () => {
    const config = { init: {}, room01: { id: 0, title: 'Комната-room01', group: '', sensors: { dTemp01: { value: 1 } } } };
    expect(applyRooms(config, validateManifest(manifest()).value)).toBe(true);
    expect(config.room01).toMatchObject({ title: 'Гостиная', group: '1 этаж', sensors: { dTemp01: { value: 1 } } });
    expect(config.room02).toEqual({ id: 1, title: 'Баня', group: 'Двор' });
    expect(config.room09).toBeUndefined();
    expect(applyRooms(config, validateManifest(manifest()).value)).toBe(false); // повтор — без изменений
  });
});

describe('accept', () => {
  test('копия описания, комнаты в config-файле и рассылка config приложениям', async () => {
    const store = fakeStore({ '/d/igumen.json': { init: {}, room01: { id: 0, title: 'Комната-room01', group: '' } } });
    const ws = fakeWs(['c1', 'c2']);
    const cat = createDeviceCatalog({ store, wsManager: ws, log });
    const res = await cat.accept('igumen', manifest());
    expect(res).toMatchObject({ ok: true, isNew: true, roomsChanged: true, pushed: 2 });
    expect(store.data['/d/igumen_devices.json']).toMatchObject({ version: 'aaaa0001', receivedAt: expect.any(String) });
    expect(store.data['/d/igumen.json'].room02.title).toBe('Баня');
    expect(ws.sent[0]).toEqual(['VUE_connections', 'c1', 'response', 'config', 'igumen', store.data['/d/igumen.json']]);

    // Та же версия при переподключении Node-RED — ничего не пишем и не рассылаем
    store.writes.length = 0; ws.sent.length = 0;
    expect(await cat.accept('igumen', manifest())).toMatchObject({ ok: true, isNew: false, roomsChanged: false, pushed: 0 });
    expect(store.writes).toEqual([]);
    expect(ws.sent).toEqual([]);
  });

  test('рабочая копия в Node-RED — ошибка в журнале; плохое описание и dID — отказ без записи', async () => {
    const store = fakeStore();
    const cat = createDeviceCatalog({ store, wsManager: fakeWs([]), log });
    await cat.accept('igumen', manifest({ source: 'lastGood', warnings: ['devices.json не прочитан (ошибка JSON) — работает рабочая копия'] }));
    expect(log.logErrorMessage).toHaveBeenCalledWith(expect.stringMatching(/работает рабочая копия/));
    store.writes.length = 0;
    expect((await cat.accept('igumen', { version: 1 })).ok).toBe(false);
    expect((await cat.accept('../x', manifest())).ok).toBe(false);
    expect(store.writes).toEqual([]);
  });
});

describe('getForApp', () => {
  test('описание и точки config-файла, которых в нём нет', async () => {
    const store = fakeStore({
      '/d/igumen.json': {
        init: { limits: {} },
        room01: { title: 'Гостиная', sensors: { dTemp01: {}, dOld01: {} }, setpoints: { sTemp01: {} } },
        common: { system: { dMode: {} } },
      },
    });
    const cat = createDeviceCatalog({ store, wsManager: fakeWs([]), log });
    expect(await cat.getForApp('igumen')).toEqual({ manifest: null, notInManifest: [] });
    await cat.accept('igumen', manifest());
    const res = await cat.getForApp('igumen');
    expect(res.manifest.version).toBe('aaaa0001');
    expect(res.notInManifest).toEqual([
      { request: 'sensors', room: 'room01', item_name: 'dOld01' },
      { request: 'setpoints', room: 'room01', item_name: 'sTemp01' },
      { request: 'system', room: 'common', item_name: 'dMode' },
    ]);
  });
});

describe('правка из приложения → Node-RED', () => {
  function nodeRed(dID = 'igumen') {
    const sent = [];
    const ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) };
    return { sent, conns: { nRED_connections: [{ clientId: 'nr1', connection: { ws, dID } }] } };
  }
  function wsWith(map, vueSent = []) {
    return {
      getUserConnections: (type) => map[type] || [],
      sendToConnection: (...a) => { vueSent.push(a); return true; },
    };
  }

  test('правка уходит в Node-RED своего dID, ответ ok → результат; reqId сопоставляется', async () => {
    const nr = nodeRed();
    const cat = createDeviceCatalog({ store: fakeStore(), wsManager: wsWith(nr.conns), log, uuid: () => 'req-1' });
    const p = cat.edit('igumen', { action: 'delete', id: 'th', baseVersion: 'v1', extra: 'x' }, { username: 'admin' });
    expect(nr.sent).toEqual([{ type: 'post', request: 'devicesEdit', name: 'igumen',
      payload: { reqId: 'req-1', action: 'delete', baseVersion: 'v1', id: 'th' } }]);
    expect(cat.onEditResult('dacha', { reqId: 'req-1', ok: true })).toBe(false); // чужой Node-RED
    expect(cat.onEditResult('igumen', { reqId: 'req-1', ok: true, action: 'delete', what: 'удалено th', backup: 2 })).toBe(true);
    await expect(p).resolves.toEqual({ action: 'delete', what: 'удалено th', backup: 2, warnings: [] });
    expect(cat.onEditResult('igumen', { reqId: 'req-1', ok: true })).toBe(false); // повтор ответа
  });

  test('отказ Node-RED с замечаниями; тайм-аут; Node-RED не подключён; плохой запрос', async () => {
    jest.useFakeTimers();
    const nr = nodeRed();
    let n = 0;
    const cat = createDeviceCatalog({ store: fakeStore(), wsManager: wsWith(nr.conns), log, uuid: () => `r${++n}`, editTimeoutMs: 1000 });
    const bad = cat.edit('igumen', { action: 'add', device: {}, baseVersion: 'v1' });
    cat.onEditResult('igumen', { reqId: 'r1', ok: false, code: 'INVALID', error: 'в правке есть ошибки', warnings: ['w1'] });
    await expect(bad).rejects.toMatchObject({ code: 'INVALID', warnings: ['w1'] });

    const slow = cat.edit('igumen', { action: 'delete', id: 'x', baseVersion: 'v1' });
    jest.advanceTimersByTime(1000);
    await expect(slow).rejects.toMatchObject({ code: 'TIMEOUT' });
    jest.useRealTimers();

    const offline = createDeviceCatalog({ store: fakeStore(), wsManager: wsWith({}), log });
    await expect(offline.edit('igumen', { action: 'delete', id: 'x', baseVersion: 'v1' })).rejects.toMatchObject({ code: 'NODERED_OFFLINE' });
    await expect(cat.edit('igumen', { action: 'drop', baseVersion: 'v1' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(cat.edit('igumen', { action: 'delete', id: 'x' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('новое описание рассылается только администраторам dID (response/devices)', async () => {
    const vueSent = [];
    const ws = wsWith({ VUE_connections: [{ clientId: 'admin' }, { clientId: 'user' }] }, vueSent);
    const levels = { admin: 3, user: 1 };
    const cat = createDeviceCatalog({ store: fakeStore(), wsManager: ws, log, getLevel: (c) => levels[c] });
    await cat.accept('igumen', manifest({ config: { dID: 'igumen', devices: [] } }));
    const devicesPush = vueSent.filter((a) => a[3] === 'devices');
    expect(devicesPush.map((a) => a[1])).toEqual(['admin']);
    expect(devicesPush[0][5].manifest.config).toEqual({ dID: 'igumen', devices: [] });
  });

  test('поиск устройств: команда в Node-RED dID, ход и итог — администраторам, последний — по запросу', () => {
    const nr = nodeRed();
    const vueSent = [];
    const ws = wsWith({ ...nr.conns, VUE_connections: [{ clientId: 'admin' }, { clientId: 'user' }] }, vueSent);
    const levels = { admin: 3, user: 2 };
    const cat = createDeviceCatalog({ store: fakeStore(), wsManager: ws, log, uuid: () => 's-1', getLevel: (c) => levels[c] });

    expect(cat.scan('igumen', { action: 'start', durationSec: 9999 }, { username: 'admin' })).toEqual({ action: 'start', reqId: 's-1', durationSec: 600 });
    expect(nr.sent).toEqual([{ type: 'post', request: 'devicesScan', name: 'igumen', payload: { reqId: 's-1', action: 'start', durationSec: 600 } }]);
    expect(cat.getScan('igumen')).toBeNull();

    const result = { reqId: 's-1', state: 'done', messages: 5, zigbee: { base: 'zigbee2mqtt', devices: [{ name: 'th_bed', exposes: [] }] },
      topics: [{ topic: 'tele/boiler/SENSOR', count: 2, fields: [{ path: 'ENERGY.Power', kind: 'number', value: 12 }] }] };
    expect(cat.onScanResult('igumen', result)).toEqual({ ok: true, pushed: 1 });
    const push = vueSent.filter((a) => a[3] === 'devicesScan');
    expect(push.map((a) => a[1])).toEqual(['admin']);
    expect(push[0][5]).toMatchObject({ state: 'done', topics: result.topics, zigbee: result.zigbee });
    expect(cat.getScan('igumen')).toMatchObject({ state: 'done', receivedAt: expect.any(String) });
    expect(cat.getScan('dacha')).toBeNull();
  });

  test('поиск: плохое действие, Node-RED не подключён, слишком большой или неверный результат', () => {
    const cat = createDeviceCatalog({ store: fakeStore(), wsManager: wsWith(nodeRed().conns), log });
    expect(() => cat.scan('igumen', { action: 'scan' })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    const offline = createDeviceCatalog({ store: fakeStore(), wsManager: wsWith({}), log });
    expect(() => offline.scan('igumen', { action: 'start' })).toThrow(expect.objectContaining({ code: 'NODERED_OFFLINE' }));
    expect(cat.onScanResult('igumen', { state: 'weird' }).ok).toBe(false);
    expect(cat.onScanResult('igumen', { state: 'done', topics: [{ topic: 'x', blob: 'x'.repeat(1600 * 1024) }] }).ok).toBe(false);
    expect(cat.getScan('igumen')).toBeNull();
  });

  test('ИК-коды: команда в Node-RED, ход обучения и коды — администраторам, последний — по запросу', () => {
    const nr = nodeRed();
    const vueSent = [];
    const ws = wsWith({ ...nr.conns, VUE_connections: [{ clientId: 'admin' }, { clientId: 'user' }] }, vueSent);
    const levels = { admin: 3, user: 2 };
    const cat = createDeviceCatalog({ store: fakeStore(), wsManager: ws, log, uuid: () => 'ir-1', getLevel: (c) => levels[c] });

    expect(cat.ir('igumen', { action: 'learn', device: 'ac', code: 'power_on', extra: 1 }, { username: 'admin' }))
      .toEqual({ reqId: 'ir-1', action: 'learn', device: 'ac', code: 'power_on' });
    expect(nr.sent).toEqual([{ type: 'post', request: 'devicesIr', name: 'igumen', payload: { reqId: 'ir-1', action: 'learn', device: 'ac', code: 'power_on' } }]);
    expect(cat.getIr('igumen')).toBeNull();

    expect(cat.onIrResult('igumen', { reqId: 'ir-1', action: 'learn', state: 'waiting', device: 'ac', code: 'power_on', codes: { ac: [] } })).toEqual({ ok: true, pushed: 1 });
    expect(cat.onIrResult('igumen', { reqId: 'ir-1', action: 'learn', state: 'saved', device: 'ac', code: 'power_on', codes: { ac: ['power_on'] } }).ok).toBe(true);
    // ответ без списка кодов — список остаётся прежним
    expect(cat.onIrResult('igumen', { reqId: 'ir-2', action: 'send', state: 'sent', device: 'ac', code: 'power_on' }).ok).toBe(true);
    const push = vueSent.filter((a) => a[3] === 'devicesIr');
    expect(push.map((a) => a[1])).toEqual(['admin', 'admin', 'admin']);
    expect(cat.getIr('igumen')).toMatchObject({ state: 'sent', codes: { ac: ['power_on'] } });
  });

  test('ИК-коды: проверка запроса и ответа, Node-RED не подключён', () => {
    const cat = createDeviceCatalog({ store: fakeStore(), wsManager: wsWith(nodeRed().conns), log });
    expect(() => cat.ir('igumen', { action: 'learn', device: 'ac' })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(() => cat.ir('igumen', { action: 'send', device: 'ac', code: 'a b' })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(() => cat.ir('igumen', { action: 'zap' })).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(cat.ir('igumen', { action: 'list' })).toMatchObject({ action: 'list' });
    const offline = createDeviceCatalog({ store: fakeStore(), wsManager: wsWith({}), log });
    expect(() => offline.ir('igumen', { action: 'list' })).toThrow(expect.objectContaining({ code: 'NODERED_OFFLINE' }));
    expect(cat.onIrResult('igumen', { state: 'weird' }).ok).toBe(false);
  });
});
