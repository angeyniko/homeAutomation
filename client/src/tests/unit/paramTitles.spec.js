// src/tests/unit/paramTitles.spec.js
// Свои названия параметров: наложение на конфигурацию (room._meta) и его снятие; модуль store
// (ответ сервера → config/SET_PARAM_TITLES, сохранение с ожиданием ответа).
jest.mock('@/store/modules/logger', () => ({
  info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn(),
  isInfoEnabled: () => false, isDevEnabled: () => false, isErrorEnabled: () => false,
}));

import { createStore } from 'vuex';
import { overlayTitles } from '@/utils/paramTitles';
import paramTitles from '@/store/modules/paramTitles';
import config from '@/store/modules/config';
import { pointOptions } from '@/utils/scenarioModel';

const cfg = () => ({
  room01: { title: 'Зал', sensors: { dTemp01: { value: 22 }, dTemp02: { value: -3 } }, _meta: { 'sensors|dTemp01': { title: 'Из Node-RED', icon: 'x' } } },
  room02: { title: 'Кухня', sensors: { dHum01: { value: 40 } } },
});

describe('overlayTitles', () => {
  test('накладывает и снимает; исходное название из _meta возвращается', () => {
    const c = cfg();
    overlayTitles(c, { 'room01|sensors|dTemp02': 'На улице', 'room01|sensors|dTemp01': 'Внутри', 'room09|sensors|x': 'нет' });
    expect(c.room01._meta['sensors|dTemp02'].title).toBe('На улице');
    expect(c.room01._meta['sensors|dTemp01']).toMatchObject({ title: 'Внутри', icon: 'x' });
    expect(c.room09).toBeUndefined();
    overlayTitles(c, { 'room02|sensors|dHum01': 'Влажность у плиты' });
    expect(c.room01._meta).toEqual({ 'sensors|dTemp01': { title: 'Из Node-RED', icon: 'x' } });
    expect(c.room02._meta['sensors|dHum01'].title).toBe('Влажность у плиты');
  });

  test('сценарии видят своё название', () => {
    const c = overlayTitles(cfg(), { 'room01|sensors|dTemp02': 'На улице' });
    expect(pointOptions(c, { titleOf: () => 'Температура' }).find((p) => p.item === 'dTemp02').title).toBe('На улице');
  });
});

describe('store paramTitles', () => {
  function setup() {
    const send = jest.fn().mockResolvedValue(null);
    const store = createStore({
      modules: { paramTitles, config, websocket: { namespaced: true, actions: { send: (_, m) => send(m) } }, popup: { namespaced: true, actions: { show: jest.fn() } } },
      getters: { dID: () => 'igumen' },
    });
    return { store, send };
  }

  test('ответ сервера — в названия и на конфигурацию, в том числе пришедшую позже', async () => {
    const { store } = setup();
    store.commit('config/SET_CONFIG', { name: 'igumen', config: cfg() });
    await store.dispatch('paramTitles/handleResponse', { request: 'paramTitles', name: 'igumen', payload: { items: { 'room01|sensors|dTemp02': 'На улице' } } });
    expect(store.getters['paramTitles/titleOf']('room01', 'sensors', 'dTemp02')).toBe('На улице');
    expect(store.getters['config/getConfig']('igumen').room01._meta['sensors|dTemp02'].title).toBe('На улице');
    store.commit('config/SET_CONFIG', { name: 'igumen', config: cfg() }); // новая конфигурация с сервера
    expect(store.getters['config/getConfig']('igumen').room01._meta['sensors|dTemp02'].title).toBe('На улице');
  });

  test('save: запрос и ожидание ответа; ошибка — отклонение с кодом', async () => {
    const { store, send } = setup();
    const p = store.dispatch('paramTitles/save', { room: 'room01', section: 'sensors', item: 'dTemp02', title: 'На улице' });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(send).toHaveBeenCalledWith({ type: 'post', request: 'paramTitles', name: 'igumen', payload: { room: 'room01', section: 'sensors', item: 'dTemp02', title: 'На улице' } });
    await store.dispatch('paramTitles/handleResponse', { request: 'paramTitlesSuccess', payload: { key: 'k' } });
    await expect(p).resolves.toEqual({ key: 'k' });
    const p2 = store.dispatch('paramTitles/save', { room: 'room01', section: 'sensors', item: 'dTemp02', title: 'x' });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    await store.dispatch('paramTitles/handleError', { message: 'Нет прав', code: 'FORBIDDEN' });
    await expect(p2).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
