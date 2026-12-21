// src/tests/unit/TelegramMenu.spec.js
// Экран «Telegram-бот»: модель меню (группы по ключу, как на сервере), модуль store (ответ, сохранение
// с ожиданием ответа), переключатели экрана и запись списка скрытого.

jest.mock('@/store/modules/logger', () => ({
  info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn(),
  isInfoEnabled: () => false, isDevEnabled: () => false, isErrorEnabled: () => false,
}));

import { mount, flushPromises } from '@vue/test-utils';
import { createStore } from 'vuex';
import telegramMenu from '@/store/modules/telegramMenu';
import TelegramMenu from '@/components/TelegramMenu.vue';
import { buildMenuModel, normalizeHidden } from '@/utils/telegramMenu';

const TITLES = { dTemp: 'Температура', dBat: 'Батарея', dPower: 'Потребление', dEnergy: 'Потребление', aPump: 'Насос' };
const std = (k) => TITLES[k.replace(/\d+$/, '')] || k;
const CONFIG = {
  init: {},
  room02: { group: 'Прихожая', sensors: { dTemp03: { value: 22 } } },
  room01: {
    group: 'Зал',
    sensors: { dTemp01: { value: 24 }, dTemp02: { value: -3 }, dBat01: { value: 90 }, dPower01: { value: 1 } },
    system: { aPump01: { value: 'ON' } },
    _meta: { 'sensors|dTemp02': { title: 'Температура Улица' } },
  },
  common: { sensors: { dEnergy01: { value: 5 } } },
};

describe('buildMenuModel', () => {
  test('комнаты по порядку, «Общие настройки» в конце; группы по стандартному названию', () => {
    const m = buildMenuModel(CONFIG, std);
    expect(m.rooms.map((r) => [r.key, r.title])).toEqual([['room01', 'Зал'], ['room02', 'Прихожая'], ['common', 'Общие настройки']]);
    expect(m.rooms[0].items.find((i) => i.key === 'room01|sensors|dTemp02')).toEqual({
      key: 'room01|sensors|dTemp02', title: 'Температура Улица', std: 'Температура', baseKey: 'dTemp',
    });
    expect(m.groups).toEqual([
      { title: 'Температура', baseKeys: ['dTemp'] },
      { title: 'Батарея', baseKeys: ['dBat'] },
      { title: 'Потребление', baseKeys: ['dPower', 'dEnergy'] },
      { title: 'Насос', baseKeys: ['aPump'] },
    ]);
  });

  test('normalizeHidden: порядок и повторы не важны', () => {
    expect(normalizeHidden({ rooms: ['b', 'a', 'a'], extra: [1] })).toEqual({ rooms: ['a', 'b'], groups: [], items: [], cameras: [] });
  });
});

async function setup({ hidden = {}, level = 3, cameras = [{ id: 'cam01', title: 'Ворота' }] } = {}) {
  const send = jest.fn().mockResolvedValue(null);
  const show = jest.fn();
  const store = createStore({
    modules: {
      telegramMenu,
      websocket: { namespaced: true, actions: { send: (_, m) => send(m) } },
      video: { namespaced: true, getters: { cameras: () => cameras }, actions: { requestCameras: jest.fn() } },
      popup: { namespaced: true, actions: { show: (_, p) => show(p) } },
      config: { namespaced: true, getters: { getConfig: () => () => CONFIG } },
      sortParams: { namespaced: true, getters: { getSensorTitle: () => std } },
    },
    getters: { dID: () => 'igumen', level: () => level },
  });
  const wrapper = mount(TelegramMenu, { global: { plugins: [store], mocks: { $store: store } } });
  await flushPromises();
  await store.dispatch('telegramMenu/handleResponse', { request: 'telegramMenu', payload: { hidden, updatedAt: '2026-12-21T09:00:00.000Z', updatedBy: 'olga' } });
  await flushPromises();
  const posts = () => send.mock.calls.map(([m]) => m).filter((m) => m.type === 'post');
  return { wrapper, store, send, show, posts };
}

describe('TelegramMenu.vue', () => {
  test('запрашивает настройку; переключатели отражают скрытое; кто и когда менял', async () => {
    const { wrapper, send } = await setup({ hidden: { groups: ['dBat'], rooms: ['room02'], cameras: ['cam01'] } });
    expect(send).toHaveBeenCalledWith({ type: 'get', request: 'telegramMenu', name: 'igumen', payload: {} });
    expect(wrapper.find('[data-test="group-dTemp"]').element.checked).toBe(true);
    expect(wrapper.find('[data-test="group-dBat"]').element.checked).toBe(false);
    expect(wrapper.find('[data-test="room-toggle-room02"]').element.checked).toBe(false);
    expect(wrapper.find('[data-test="item-room02|sensors|dTemp03"]').element.disabled).toBe(true); // комната скрыта
    expect(wrapper.find('[data-test="item-room01|sensors|dBat01"]').element.disabled).toBe(true); // параметр скрыт целиком
    expect(wrapper.text()).toContain('скрыт параметр «Батарея»');
    expect(wrapper.text()).toContain('Температура Улица · Температура');
    expect(wrapper.find('[data-test="camera-cam01"]').element.checked).toBe(false);
    expect(wrapper.find('[data-test="updated"]').text()).toContain('olga');
    expect(wrapper.find('[data-test="save"]').element.disabled).toBe(true);
  });

  test('правки копятся и уходят кнопкой «Сохранить» одним списком; группа — все её ключи', async () => {
    const { wrapper, store, posts, show } = await setup();
    await wrapper.find('[data-test="group-dPower"]').setValue(false);
    await wrapper.find('[data-test="item-room01|sensors|dTemp02"]').setValue(false);
    await wrapper.find('[data-test="camera-cam01"]').setValue(false);
    expect(wrapper.find('[data-test="save"]').element.disabled).toBe(false);
    await wrapper.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(posts()).toEqual([{
      type: 'post', request: 'telegramMenu', name: 'igumen',
      payload: { hidden: { rooms: [], groups: ['dEnergy', 'dPower'], items: ['room01|sensors|dTemp02'], cameras: ['cam01'] } },
    }]);
    await store.dispatch('telegramMenu/handleResponse', { request: 'telegramMenuSuccess', payload: posts()[0].payload });
    await flushPromises();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(wrapper.find('[data-test="save"]').element.disabled).toBe(true);
  });

  test('«Отменить изменения» и «Показать всё»; ошибка сервера — на экране', async () => {
    const { wrapper, store } = await setup({ hidden: { rooms: ['room01'] } });
    await wrapper.find('[data-test="room-toggle-room02"]').setValue(false);
    await wrapper.find('[data-test="revert"]').trigger('click');
    expect(wrapper.find('[data-test="room-toggle-room02"]').element.checked).toBe(true);
    await wrapper.find('[data-test="show-all"]').trigger('click');
    expect(wrapper.find('[data-test="room-toggle-room01"]').element.checked).toBe(true);
    await wrapper.find('[data-test="save"]').trigger('click');
    await store.dispatch('telegramMenu/handleError', { message: 'Неверная настройка меню', code: 'BAD_MENU' });
    await flushPromises();
    expect(wrapper.find('[data-test="error"]').text()).toBe('Неверная настройка меню');
  });

  test('уровень ниже 3 — запрос не отправляется', async () => {
    const { send } = await setup({ level: 2 });
    expect(send.mock.calls.some(([m]) => m.request === 'telegramMenu')).toBe(false);
  });
});
