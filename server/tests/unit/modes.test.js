// tests/unit/modes.test.js
// Режимы работы: хранилище на настоящих файлах (временный DATA_DIR, tests/setup.js), служба
// (рассылка Vue, Node-RED, Telegram о смене охраны), условие mode в сценариях.
'use strict';

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { createModeStore, describeChange } = require('../../services/modeStore');
const { createModeService } = require('../../services/modeService');
const { validateScenario } = require('../../services/scenarioStore');
const { fileCache } = require('../../services/configStore');

const DATA = process.env.DATA_DIR;
let t = 0;
const store = createModeStore({ now: () => new Date(Date.UTC(2026, 11, 18, 9, 0, t++)).toISOString() });

beforeEach(() => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fileCache.clear();
});

describe('modeStore', () => {
  test('первое чтение — файл с «Все дома»; дальше режимы только из файла', async () => {
    expect((await store.get('igumen')).active).toEqual(['home']);
    const file = JSON.parse(fs.readFileSync(path.join(DATA, 'igumen_modes.json'), 'utf8'));
    expect(file).toMatchObject({ active: ['home'], source: 'default', history: [] });
    await store.change('igumen', { active: [] }, { username: 'ivan' });
    fileCache.clear(); // как после перезапуска сервера
    expect((await store.get('igumen')).active).toEqual([]); // не возвращается к «Все дома»
  });

  test('включение режима выключает его пару; несколько режимов вместе', async () => {
    let r = await store.change('igumen', { mode: 'guard', on: true }, { username: 'ivan' });
    expect(r).toMatchObject({ changed: true, off: ['home'], prev: ['home'] });
    expect(r.state.active).toEqual(['guard']);
    r = await store.change('igumen', { mode: 'eco', on: true }, { username: 'ivan' });
    expect(r.state.active).toEqual(['guard', 'eco']);
    r = await store.change('igumen', { mode: 'normal', on: true });
    expect(r.state.active).toEqual(['guard', 'normal']);
    expect(r.off).toEqual(['eco']);
    r = await store.change('igumen', { mode: 'home', on: true }, { username: 'olga' }, 'telegram');
    expect(r.state).toMatchObject({ active: ['home', 'normal'], changedBy: 'olga', source: 'telegram' });
    expect(r.state.history[0]).toMatchObject({ by: 'olga', source: 'telegram', mode: 'home', on: true, active: ['home', 'normal'] });
    expect(r.state.history).toHaveLength(4);
  });

  test('выключить всё допустимо; повтор — без изменений', async () => {
    await store.get('igumen');
    let r = await store.change('igumen', { mode: 'home', on: false });
    expect(r.state.active).toEqual([]);
    r = await store.change('igumen', { mode: 'home', on: false });
    expect(r.changed).toBe(false);
  });

  test('набор целиком: противоречие и неизвестный режим — ошибки', async () => {
    await expect(store.change('igumen', { active: ['home', 'guard'] })).rejects.toMatchObject({ code: 'MODE_CONFLICT' });
    await expect(store.change('igumen', { active: ['eco', 'normal'] })).rejects.toMatchObject({ code: 'MODE_CONFLICT' });
    await expect(store.change('igumen', { active: ['party'] })).rejects.toMatchObject({ code: 'BAD_MODE' });
    await expect(store.change('igumen', { mode: 'party', on: true })).rejects.toMatchObject({ code: 'BAD_MODE' });
    await expect(store.change('igumen', { mode: 'eco', on: 'да' })).rejects.toMatchObject({ code: 'BAD_MODE' });
    await expect(store.change('igumen', {})).rejects.toMatchObject({ code: 'BAD_MODE' });
    const r = await store.change('igumen', { active: ['normal', 'guard', 'normal'] });
    expect(r.state.active).toEqual(['guard', 'normal']); // порядок и без повторов
  });

  test('describeChange', () => {
    expect(describeChange({ mode: 'guard', on: true, off: ['home'] }, ['guard'])).toBe('Охрана — включён (Все дома — выключен)');
    expect(describeChange({ active: [] }, [])).toBe('режимы: ни один не выбран');
  });
});

describe('modeService', () => {
  function setup() {
    const ws = (open = true) => ({ readyState: open ? WebSocket.OPEN : WebSocket.CLOSED, send: jest.fn() });
    const vue = { v1: ws(), v2: ws(), v3: ws() };
    const red = [ws()];
    const sessions = { v1: { dID: 'igumen', level: 1 }, v2: { dID: 'igumen', level: 3 }, v3: { dID: 'other', level: 4 } };
    const wsManager = {
      getUserConnections: jest.fn((type) => (type === 'VUE_connections'
        ? Object.entries(vue).map(([clientId, w]) => ({ clientId, connection: { ws: w } }))
        : red.map((w, i) => ({ clientId: `r${i}`, connection: { ws: w } })))),
    };
    const tg = { sendToUsers: jest.fn(async () => 1) };
    const userStore = {
      findUsersForNotification: jest.fn(async () => [
        { username: 'a', telegram: { chatId: '1' } }, { username: 'b' }, { username: 'c', telegram: { chatId: '3' }, notify: { telegram: false } },
      ]),
    };
    const onChange = jest.fn();
    const svc = createModeService({ store, wsManager, auth: { getSession: (id) => sessions[id] }, userStore, getTelegram: () => tg, onChange });
    return { svc, vue, red, tg, onChange };
  }
  const parsed = (w, i = 0) => JSON.parse(w.send.mock.calls[i][0]);
  const flush = () => new Promise((r) => setImmediate(r));

  test('смена режима: всем Vue объекта (любой уровень), Node-RED; об охране — в Telegram', async () => {
    const { svc, vue, red, tg, onChange } = setup();
    const r = await svc.change('igumen', { mode: 'guard', on: true }, { username: 'ivan' }, 'app');
    await flush();
    expect(onChange).toHaveBeenCalledWith('igumen', expect.objectContaining({ active: ['guard'] })); // перепроверка уведомлений
    expect(r).toMatchObject({ changed: true, delivered: 1, state: { active: ['guard'] } });
    expect(parsed(vue.v1)).toMatchObject({ type: 'response', request: 'modes', name: 'igumen', payload: { active: ['guard'], changedBy: 'ivan' } });
    expect(vue.v2.send).toHaveBeenCalled();
    expect(vue.v3.send).not.toHaveBeenCalled(); // другой объект
    expect(parsed(red[0])).toMatchObject({ type: 'post', request: 'modes', name: 'igumen', payload: { active: ['guard'], changedBy: 'ivan' } });
    expect(tg.sendToUsers).toHaveBeenCalledTimes(1);
    const [users, msg] = tg.sendToUsers.mock.calls[0];
    expect(users.map((u) => u.username)).toEqual(['a']);
    expect(msg.payload.message).toBe('🛡️ Охрана включена (ivan, приложение)');
  });

  test('смена без охраны — без Telegram; выключение охраны включением «Все дома» — сообщение', async () => {
    const { svc, tg } = setup();
    await svc.change('igumen', { mode: 'eco', on: true }, { username: 'ivan' });
    await flush();
    expect(tg.sendToUsers).not.toHaveBeenCalled();
    await svc.change('igumen', { mode: 'guard', on: true }, { username: 'ivan' });
    await svc.change('igumen', { mode: 'home', on: true }, { username: 'olga' }, 'telegram');
    await flush();
    expect(tg.sendToUsers.mock.calls.map((c) => c[1].payload.message)).toEqual([
      '🛡️ Охрана включена (ivan, приложение)', '🔓 Охрана выключена (olga, Telegram)',
    ]);
  });

  test('без изменений — ничего не рассылается; Node-RED при подключении получает режимы', async () => {
    const { svc, vue, red } = setup();
    await svc.change('igumen', { mode: 'home', on: true });
    expect(vue.v1.send).not.toHaveBeenCalled();
    expect(await svc.sendToNodeRED('igumen')).toBe(1);
    expect(parsed(red[0])).toMatchObject({ request: 'modes', payload: { active: ['home'] } });
  });

  test('клиенту — не больше 10 записей журнала', async () => {
    const { svc } = setup();
    for (let i = 0; i < 7; i++) {
      await svc.change('igumen', { mode: 'eco', on: true });
      await svc.change('igumen', { mode: 'eco', on: false });
    }
    expect((await svc.getState('igumen')).history).toHaveLength(10);
  });
});

describe('сценарии: условие mode', () => {
  const sc = (when) => ({ id: 'g', title: 'Охрана', when, then: [{ notify: 'x' }] });
  test('режим и «НЕ режим» принимаются, неизвестный — ошибка', () => {
    expect(validateScenario(sc({ all: [{ mode: 'guard' }, { not: { mode: 'home' } }] })).when.all[0]).toEqual({ mode: 'guard' });
    expect(() => validateScenario(sc({ mode: 'party' }))).toThrow();
    expect(() => validateScenario(sc({ mode: 'guard', op: 'eq' }))).toThrow(/только для point/);
  });
});
