// tests/unit/cameraAlerts.test.js
// Настройки камеры «что делать при движении»: хранилище на настоящих файлах (временный DATA_DIR,
// tests/setup.js) и служба (только видимые камеры, рассылка сессиям объекта).
'use strict';

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { createCameraAlertStore, validateSettings, DEFAULTS } = require('../../services/cameraAlertStore');
const { createCameraAlertService } = require('../../services/cameraAlertService');
const { fileCache } = require('../../services/configStore');
const cfg = require('../../services/authConfig');

const DATA = process.env.DATA_DIR;
const store = createCameraAlertStore({ now: () => Date.UTC(2026, 11, 18, 9, 0, 0) });

beforeEach(() => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fileCache.clear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('cameraAlertStore', () => {
  test('нет файла — значения по умолчанию (только видео, как раньше), файл не создаётся', async () => {
    expect(await store.get('igumen', 'cam01')).toEqual(DEFAULTS);
    expect(DEFAULTS).toMatchObject({ notify: false, photo: false, video: true, channel: 'telegram' });
    expect(fs.existsSync(path.join(DATA, 'igumen_camera_alerts.json'))).toBe(false);
  });

  test('запись и чтение после перезапуска; лишние поля отбрасываются', async () => {
    await store.save('igumen', 'cam01', { notify: true, video: false, channel: 'both', modes: ['guard'], junk: 1 }, { username: 'ivan' });
    fileCache.clear();
    const s = await store.get('igumen', 'cam01');
    expect(s).toMatchObject({ notify: true, photo: false, video: false, channel: 'both', modes: ['guard'], updatedBy: 'ivan' });
    expect(s.junk).toBeUndefined();
    const file = JSON.parse(fs.readFileSync(path.join(DATA, 'igumen_camera_alerts.json'), 'utf8'));
    expect(Object.keys(file)).toEqual(['cam01']);
    expect(await store.get('dacha', 'cam01')).toEqual(DEFAULTS); // другой объект — свои настройки
  });

  test('проверки: несовместимые режимы, даты, канал, время, камера', async () => {
    expect(() => validateSettings({ modes: ['home', 'guard'] })).toThrow(/никогда не сработают/);
    expect(() => validateSettings({ periods: [{ type: 'dates', from: '2026-12-31', to: '2026-01-01' }] })).toThrow(/позже/);
    expect(() => validateSettings({ channel: 'sms' })).toThrow(/Неверные настройки/);
    expect(() => validateSettings({ intervals: [{ from: '25:00', to: '01:00' }] })).toThrow(/Неверные настройки/);
    await expect(store.save('igumen', '../x', {})).rejects.toMatchObject({ code: 'BAD_CAMERA_ALERT' });
  });
});

describe('cameraAlertService', () => {
  const CAMS = { 1: [{ id: 'cam01' }], 2: [{ id: 'cam01' }, { id: 'cam02' }] };
  function setup() {
    const sockets = {
      a: { readyState: WebSocket.OPEN, send: jest.fn() },
      b: { readyState: WebSocket.OPEN, send: jest.fn() },
      x: { readyState: WebSocket.OPEN, send: jest.fn() },
    };
    const sessions = { a: { dID: 'igumen', level: 1 }, b: { dID: 'igumen', level: 2 }, x: { dID: 'dacha', level: 2 } };
    const service = createCameraAlertService({
      store,
      wsManager: {
        getUserConnections: (_t, dID) => Object.keys(sessions).filter((k) => sessions[k].dID === dID)
          .map((k) => ({ clientId: k, connection: { ws: sockets[k] } })),
      },
      auth: { getSession: (id) => sessions[id] },
      listCameras: (session) => CAMS[session.level] || [],
    });
    return { service, sockets, sessions };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  test('getForSession — только видимые камеры, с умолчаниями', async () => {
    const { service, sessions } = setup();
    expect(await service.getForSession(sessions.a)).toEqual({ items: { cam01: DEFAULTS } });
    expect(Object.keys((await service.getForSession(sessions.b)).items)).toEqual(['cam01', 'cam02']);
  });

  test('change — запись и рассылка сессиям объекта (каждой — её камеры), чужой объект не получает', async () => {
    const { service, sockets, sessions } = setup();
    const r = await service.change(sessions.b, { cameraId: 'cam02', settings: { photo: true } }, { username: 'ivan' });
    expect(r).toEqual({ cameraId: 'cam02', delivered: 2 });
    await flush();
    const msgA = JSON.parse(sockets.a.send.mock.calls[0][0]);
    const msgB = JSON.parse(sockets.b.send.mock.calls[0][0]);
    expect(msgA).toMatchObject({ type: 'response', request: 'cameraAlerts', name: 'igumen' });
    expect(Object.keys(msgA.payload.items)).toEqual(['cam01']);
    expect(msgB.payload.items.cam02).toMatchObject({ photo: true, video: true });
    expect(sockets.x.send).not.toHaveBeenCalled();
  });

  test('камера, которую сессия не видит, — CAMERA_NOT_FOUND', async () => {
    const { service, sessions } = setup();
    await expect(service.change(sessions.a, { cameraId: 'cam02', settings: {} })).rejects.toMatchObject({ code: 'CAMERA_NOT_FOUND' });
  });

  test('уровни доступа: смотреть — 1, менять — 2; рассылку делает служба', () => {
    expect(cfg.REQUIRED_LEVEL.get.cameraAlerts).toBe(1);
    expect(cfg.REQUIRED_LEVEL.post.cameraAlerts).toBe(2);
    expect(cfg.NO_BROADCAST_POST.has('cameraAlerts')).toBe(true);
  });
});
