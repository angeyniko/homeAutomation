// Регуляторы: хранилище на настоящих файлах во временном DATA_DIR (tests/setup.js) и служба правки.
'use strict';

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { createRegulatorStore } = require('../../services/regulatorStore');
const { createRegulatorService } = require('../../services/regulatorService');
const { fileCache } = require('../../services/configStore');

const DATA = process.env.DATA_DIR;
const P = (room, item) => ({ room, item });
const reg = (extra = {}) => ({
  id: 'bedroom', title: 'Спальня', room: 'room02',
  measure: { points: [P('room02', 'dTemp01')] },
  setpoint: { point: P('room02', 'sTemp02') },
  heat: { switch: P('room02', 'aHeat02') },
  ...extra,
});

let t = Date.parse('2026-12-21T09:00:00Z');
const store = createRegulatorStore({ now: () => t });

beforeEach(() => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fileCache.clear();
});

describe('regulatorStore', () => {
  test('нет файла — null; создание пишет <dID>_regulators.json с настройками по умолчанию', async () => {
    expect(await store.read('d1')).toBeNull();
    const r = await store.save('d1', { ...reg(), evil: 1 }, { username: 'admin' }, { mustBeNew: true });
    expect(r).toMatchObject({ id: 'bedroom', created: true });
    const file = JSON.parse(fs.readFileSync(path.join(DATA, 'd1_regulators.json'), 'utf8'));
    expect(file.settings).toMatchObject({ season: 'winter', tzOffsetMin: 180 });
    expect(file.regulators.bedroom).toMatchObject({ title: 'Спальня', updatedBy: 'admin', createdAt: '2026-12-21T09:00:00.000Z' });
    expect(file.regulators.bedroom.evil).toBeUndefined();
  });

  test('правка, включение, удаление, настройки; ошибки EXISTS, NOT_FOUND, BAD_REGULATOR', async () => {
    await store.save('d1', reg(), null, { mustBeNew: true });
    await expect(store.save('d1', reg(), null, { mustBeNew: true })).rejects.toMatchObject({ code: 'EXISTS' });
    await expect(store.save('d1', reg({ id: 'x' }), null, { mustExist: true })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    t += 1000;
    await store.save('d1', reg({ title: 'Спальня 2' }), { username: 'u' }, { mustExist: true });
    const after = await store.read('d1');
    expect(after.regulators.bedroom).toMatchObject({ title: 'Спальня 2', createdAt: '2026-12-21T09:00:00.000Z', updatedBy: 'u' });
    await store.setEnabled('d1', 'bedroom', false, null);
    expect((await store.read('d1')).regulators.bedroom.enabled).toBe(false);
    await expect(store.setEnabled('d1', 'bedroom', 'no')).rejects.toMatchObject({ code: 'BAD_REGULATOR' });
    await store.saveSettings('d1', { season: 'summer' });
    expect((await store.read('d1')).settings.season).toBe('summer');
    await expect(store.saveSettings('d1', { season: 'auto' })).rejects.toMatchObject({ code: 'BAD_REGULATOR' });
    await store.remove('d1', 'bedroom');
    expect((await store.read('d1')).regulators).toEqual({});
    await expect(store.remove('d1', 'bedroom')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('regulatorService', () => {
  function setup() {
    const ws = (open = true) => ({ readyState: open ? WebSocket.OPEN : WebSocket.CLOSED, send: jest.fn() });
    const vue = { v1: ws(), v2: ws(), v3: ws() };
    const sessions = { v1: { dID: 'd1', level: 2 }, v2: { dID: 'd1', level: 1 }, v3: { dID: 'other', level: 4 } };
    const wsManager = { getUserConnections: () => Object.entries(vue).map(([clientId, w]) => ({ clientId, connection: { ws: w } })) };
    const onChange = jest.fn();
    const svc = createRegulatorService({ store, wsManager, auth: { getSession: (id) => sessions[id] }, onChange });
    return { svc, vue, onChange };
  }

  test('правка: набор — Vue своего dID с уровнем ≥ 2 и автоматике', async () => {
    const { svc, vue, onChange } = setup();
    const r = await svc.applyChange('d1', 'create', reg(), { username: 'admin' });
    expect(r.id).toBe('bedroom');
    const sent = JSON.parse(vue.v1.send.mock.calls[0][0]);
    expect(sent).toMatchObject({ type: 'response', request: 'regulators', name: 'd1' });
    expect(Object.keys(sent.payload.regulators)).toEqual(['bedroom']);
    expect(vue.v2.send).not.toHaveBeenCalled();
    expect(vue.v3.send).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledWith('d1', sent.payload);
  });

  test('неизвестное действие — BAD_ACTION; ошибка хранилища не рассылается', async () => {
    const { svc, vue, onChange } = setup();
    await expect(svc.applyChange('d1', 'drop', {})).rejects.toMatchObject({ code: 'BAD_ACTION' });
    await expect(svc.applyChange('d1', 'create', { id: 'x' })).rejects.toMatchObject({ code: 'BAD_REGULATOR' });
    expect(vue.v1.send).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });
});
