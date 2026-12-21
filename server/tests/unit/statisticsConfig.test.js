'use strict';

const SC = require('../../services/statisticsConfig.js');

describe('statisticsConfig', () => {
  test('пустой файл — конфигурация по умолчанию: все события, без параметров', () => {
    const { config, notes, migrated } = SC.normalize(null);
    expect(config).toEqual({
      version: 2, params: {}, regulators: {}, views: [],
      events: { notifications: true, scenarios: true, regulators: true, modes: true, commands: true, connection: true },
    });
    expect(notes).toEqual([]);
    expect(migrated).toBe(false);
  });

  test('перевод старого формата «Аналитики»', () => {
    const legacy = {
      room1: {
        dTemp01: [{ id: 'a', value: true, setpoint: true, devSetpoint: true, changeSeason: true, savePeriod: 0, sensityRate: 0.3 }],
        dHum01: [{ id: 'b', value: true, setpoint: false, savePeriod: 60, sensityRate: 1 }],
        dPress01: [{ id: 'c', value: true, savePeriod: 302400 }],
      },
    };
    expect(SC.isLegacy(legacy)).toBe(true);
    const { config, notes, migrated } = SC.normalize(legacy);
    expect(migrated).toBe(true);
    expect(config.params['room1|dTemp01']).toMatchObject({ mode: 'change', threshold: 0.3, heartbeatMin: 60 });
    expect(config.params['room1|sTemp01']).toMatchObject({ request: 'setpoints', mode: 'change', threshold: 0, heartbeatMin: 0 });
    expect(config.params['room1|dHum01']).toMatchObject({ mode: 'interval', intervalMin: 60, agg: 'avg' });
    expect(config.params['room1|dPress01'].intervalMin).toBe(1440);
    expect(config.events.regulators).toBe(true);
    expect(notes.join('\n')).toMatch('уставка устройства');
    expect(notes.join('\n')).toMatch('сокращён до суток');
  });

  test('правка параметра: значения по умолчанию и проверка', () => {
    const base = SC.emptyConfig();
    const { config, id } = SC.applyAction(base, 'param', { room: 'room1', item: 'dTemp01', mode: 'interval', intervalMin: 10 });
    expect(id).toBe('room1|dTemp01');
    expect(config.params[id]).toEqual({
      room: 'room1', item: 'dTemp01', enabled: true, mode: 'interval', threshold: 0.5,
      heartbeatMin: 60, intervalMin: 10, agg: 'avg', condition: null,
    });
    expect(base.params).toEqual({}); // исходная не меняется
    expect(() => SC.applyAction(base, 'param', { room: 'room 1', item: 'x' })).toThrow();
    expect(() => SC.applyAction(base, 'param', { room: 'r', item: 'x', intervalMin: 0 })).toThrow();
    expect(() => SC.applyAction(base, 'param', { room: 'r', item: '__proto__' })).toThrow();
    const del = SC.applyAction(config, 'deleteParam', { room: 'room1', item: 'dTemp01' });
    expect(del.config.params).toEqual({});
    expect(() => SC.applyAction(base, 'deleteParam', { id: 'x|y' })).toThrow('не записывается');
  });

  test('регуляторы, события, графики', () => {
    let c = SC.applyAction(SC.emptyConfig(), 'regulator', { id: 'bedroom' }).config;
    expect(c.regulators).toEqual({ bedroom: { enabled: true } });
    c = SC.applyAction(c, 'regulator', { id: 'bedroom', enabled: false }).config;
    expect(c.regulators).toEqual({});
    c = SC.applyAction(c, 'events', { commands: false }).config;
    expect(c.events.commands).toBe(false);
    expect(c.events.modes).toBe(true);
    expect(() => SC.applyAction(c, 'events', { other: true })).toThrow();
    c = SC.applyAction(c, 'view', { id: 'v1', title: 'Климат', series: ['room1|dTemp01'], period: 'week' }).config;
    c = SC.applyAction(c, 'view', { id: 'v1', title: 'Климат 2', series: ['room1|dTemp01'] }).config;
    expect(c.views).toEqual([{ id: 'v1', title: 'Климат 2', series: ['room1|dTemp01'], period: 'day', events: [] }]);
    c = SC.applyAction(c, 'deleteView', { id: 'v1' }).config;
    expect(c.views).toEqual([]);
    expect(() => SC.applyAction(c, 'bad', {})).toThrow('Неизвестное действие');
  });

  test('ошибочные части нового формата отбрасываются с пояснением', () => {
    const { config, notes } = SC.normalize({
      version: 2,
      params: { a: { room: 'r', item: 'dTemp01' }, b: { room: 'r' } },
      regulators: { ok: { enabled: true }, 'bad id': {} },
      views: [{ id: 'v', title: '', series: [] }],
    });
    expect(Object.keys(config.params)).toEqual(['r|dTemp01']);
    expect(Object.keys(config.regulators)).toEqual(['ok']);
    expect(config.views).toEqual([]);
    expect(notes).toHaveLength(2);
  });
});
