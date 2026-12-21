// tests/unit/telegramMenu.test.js
// Видимость меню Telegram-бота: файл <dID>_telegram_menu.json (временный DATA_DIR, tests/setup.js),
// проверка, рассылка окнам уровня 3+, подписка бота; группы параметров по внутреннему ключу (objectView).
'use strict';

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { createTelegramMenuService, normalize } = require('../../services/telegramMenuService');
const { fileCache } = require('../../services/configStore');
const ov = require('../../services/objectView');
const cfg = require('../../services/authConfig');

const DATA = process.env.DATA_DIR;

function setup() {
  const admin = { readyState: WebSocket.OPEN, send: jest.fn() };
  const viewer = { readyState: WebSocket.OPEN, send: jest.fn() };
  const sessions = { a: { dID: 'igumen', level: 3 }, v: { dID: 'igumen', level: 1 } };
  const service = createTelegramMenuService({
    wsManager: {
      getUserConnections: () => [{ clientId: 'a', connection: { ws: admin } }, { clientId: 'v', connection: { ws: viewer } }],
    },
    auth: { getSession: (id) => sessions[id] },
    now: () => Date.UTC(2026, 11, 21, 9, 0, 0),
  });
  return { service, admin, viewer };
}

beforeEach(() => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fileCache.clear();
});

describe('telegramMenuService', () => {
  test('нет файла — видно всё', async () => {
    const { service } = setup();
    expect(await service.get('igumen')).toEqual({
      hidden: { rooms: [], groups: [], items: [], cameras: [] }, updatedAt: null, updatedBy: null,
    });
  });

  test('запись: файл, рассылка только окнам уровня 3+, подписчик узнаёт об изменении', async () => {
    const { service, admin, viewer } = setup();
    const changed = jest.fn();
    service.onChange(changed);
    const hidden = { rooms: ['room02'], groups: ['dBat', 'dConnect'], items: ['room01|sensors|dTemp02'], cameras: ['cam02'] };
    const r = await service.change('igumen', { hidden, extra: 1 }, { username: 'olga' });
    expect(r).toMatchObject({ hidden, updatedAt: '2026-12-21T09:00:00.000Z', updatedBy: 'olga', delivered: 1 });
    const file = JSON.parse(fs.readFileSync(path.join(DATA, 'igumen_telegram_menu.json'), 'utf8'));
    expect(file).toEqual({ hidden, updatedAt: '2026-12-21T09:00:00.000Z', updatedBy: 'olga' });
    expect(JSON.parse(admin.send.mock.calls[0][0])).toMatchObject({ type: 'response', request: 'telegramMenu', name: 'igumen', payload: { hidden } });
    expect(viewer.send).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledWith('igumen', expect.objectContaining({ hidden }));
    expect((await service.get('igumen')).hidden).toEqual(hidden);
  });

  test('неверные данные отклоняются; испорченный файл читается как пустые списки', async () => {
    const { service } = setup();
    await expect(service.change('igumen', { hidden: { rooms: ['bad key!'] } })).rejects.toMatchObject({ code: 'BAD_MENU' });
    await expect(service.change('igumen', {})).rejects.toMatchObject({ code: 'BAD_MENU' });
    expect(normalize({ hidden: { rooms: 'room01', items: ['ok|sensors|x', 5, 'ok|sensors|x'] } }).hidden)
      .toEqual({ rooms: [], groups: [], items: ['ok|sensors|x'], cameras: [] });
  });

  test('права: смотреть и менять — уровень 3; рассылает сама служба', () => {
    expect(cfg.REQUIRED_LEVEL.get.telegramMenu).toBe(3);
    expect(cfg.REQUIRED_LEVEL.post.telegramMenu).toBe(3);
    expect(cfg.NO_BROADCAST_POST.has('telegramMenu')).toBe(true);
  });
});

describe('objectView: группы параметров и видимость', () => {
  const CONFIG = {
    room01: {
      group: 'Зал',
      sensors: { dTemp01: { value: 24 }, dTemp02: { value: -3 }, dBat01: { value: 90 }, dPower01: { value: 5 } },
      _meta: { 'sensors|dTemp02': { title: 'Температура Улица' } },
    },
    room02: { group: 'Прихожая', sensors: { dTemp03: { value: 22 }, dEnergy01: { value: 7 } } },
  };

  test('группа — по внутреннему ключу, своё название на неё не влияет; одинаковые стандартные названия — одна группа', () => {
    const groups = ov.paramGroups(ov.buildRooms(CONFIG));
    expect(groups.map((g) => [g.id, g.title, g.baseKeys, g.entries.length])).toEqual([
      ['dTemp', 'Температура', ['dTemp'], 3],
      ['dBat', 'Батарея', ['dBat'], 1],
      ['dPower', 'Потребление', ['dPower', 'dEnergy'], 2],
    ]);
    expect(groups[0].entries.map((e) => e.item.title)).toEqual(['Температура', 'Температура Улица', 'Температура']);
  });

  test('visibleRooms: скрытые комнаты, группы и отдельные параметры; пустая комната пропадает', () => {
    const rooms = ov.buildRooms(CONFIG);
    const v = ov.visibleRooms(rooms, { groups: ['dBat', 'dPower', 'dEnergy'], items: ['room01|sensors|dTemp02'], rooms: [] });
    expect(v.map((r) => [r.key, r.items.map((i) => i.key)])).toEqual([['room01', ['dTemp01']], ['room02', ['dTemp03']]]);
    expect(ov.visibleRooms(rooms, { rooms: ['room01'], items: ['room02|sensors|dTemp03', 'room02|sensors|dEnergy01'] })).toEqual([]);
    expect(rooms[0].items).toHaveLength(4); // исходные комнаты не меняются
  });
});
