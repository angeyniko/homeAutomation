// Редактор устройств: модель формы (utils/deviceModel), store/modules/devices, экраны DeviceList и DeviceEditor.
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { createStore } from 'vuex';
import { mount, flushPromises } from '@vue/test-utils';
import devices from '@/store/modules/devices';
import { toForm, fromForm, emptyForm, checkForm } from '@/utils/deviceModel';
import DeviceList from '@/components/DeviceList.vue';
import DeviceEditor from '@/components/DeviceEditor.vue';

const KITCHEN = {
  id: 'kitchen',
  title: 'Датчик на кухне',
  topic: 'zigbee2mqtt/kitchen',
  room: 'room01',
  _comment: 'пояснение',
  points: [
    { item_name: 'temperature01', path: 'temperature', decimals: 1, deadband: 0.2 },
    { item_name: 'relay01', request: 'system', type: 'bool', path: 'state', map: { ON: true, OFF: false },
      set: { field: 'state', map: { true: 'ON', false: 'OFF' }, qos: 0 } },
  ],
};

const manifest = (over = {}) => ({
  version: 'v1',
  source: 'file',
  warnings: [],
  rooms: { room01: { title: 'Кухня', group: '' } },
  devices: [{
    id: 'kitchen', title: 'Датчик на кухне', topic: 'zigbee2mqtt/kitchen', room: 'room01',
    points: [
      { request: 'sensors', room: 'room01', item_name: 'temperature01', type: 'num', writable: false },
      { request: 'system', room: 'room01', item_name: 'relay01', type: 'bool', writable: true },
    ],
  }],
  config: { dID: 'igumen', rooms: { room01: { title: 'Кухня', group: '', _note: 'x' } }, devices: [KITCHEN] },
  ...over,
});

function setup({ dID = 'igumen', withManifest = true } = {}) {
  const send = jest.fn().mockResolvedValue(null);
  const popup = jest.fn();
  const store = createStore({
    modules: {
      devices,
      websocket: { namespaced: true, actions: { send: (_, m) => send(m) } },
      popup: { namespaced: true, actions: { show: (_, p) => popup(p) } },
    },
    getters: { dID: () => dID },
  });
  store.commit('devices/RESET');
  if (withManifest) store.commit('devices/SET', { manifest: manifest(), notInManifest: [] });
  return { store, send, popup };
}

const router = () => ({ push: jest.fn() });

describe('deviceModel', () => {
  test('toForm → fromForm без правок возвращает то же описание (с полями вне формы)', () => {
    const { device, errors } = fromForm(toForm(KITCHEN));
    expect(errors).toEqual([]);
    expect(device).toEqual(KITCHEN);
  });

  test('пустые поля удаляются, числа — числами, set выключается', () => {
    const f = toForm(KITCHEN);
    f.points[0].decimals = '';
    f.points[0].deadband = '0.5';
    f.points[1].setOn = false;
    f.timeoutSec = '120';
    const { device } = fromForm(f);
    expect(device.points[0]).toEqual({ item_name: 'temperature01', path: 'temperature', deadband: 0.5 });
    expect(device.points[1].set).toBeUndefined();
    expect(device.timeoutSec).toBe(120);
    expect(Object.keys(device).slice(0, 5)).toEqual(['id', 'title', 'topic', 'room', 'timeoutSec']);
  });

  test('новая точка не получает request/type по умолчанию; неверный map — ошибка', () => {
    const f = emptyForm('room01');
    Object.assign(f, { id: 'x', topic: 't' });
    f.points[0].item_name = 'humidity01';
    f.points[0].map = '{oops';
    const { device, errors } = fromForm(f);
    expect(device.points[0]).toEqual({ item_name: 'humidity01' });
    expect(errors[0]).toMatch(/map/);
  });

  test('checkForm: повторы, комната, уставка, чужая точка, существующий id', () => {
    const f = emptyForm();
    Object.assign(f, { id: 'kitchen', topic: '' });
    f.points[0].item_name = 'temperature01';
    f.points[0].room = 'room01';
    const owners = { 'sensors|room01|temperature01': 'kitchen' };
    const errs = checkForm(f, { pointOwners: owners, rooms: { room01: {} }, existingIds: ['kitchen'] });
    expect(errs.join('\n')).toMatch(/уже есть/);
    expect(errs.join('\n')).toMatch(/топик/);
    expect(errs.join('\n')).toMatch(/у устройства kitchen/);

    // Своё же устройство — не повтор
    const own = toForm(KITCHEN);
    expect(checkForm(own, { pointOwners: { 'sensors|room01|temperature01': 'kitchen' }, rooms: { room01: {} },
      originalId: 'kitchen', existingIds: ['kitchen'] })).toEqual([]);

    own.points.push({ ...own.points[0] });
    own.points[1].request = 'setpoints';
    own.points[1].item_name = 'temp';
    own.points[0].room = 'room99';
    const e2 = checkForm(own, { rooms: { room01: {} }, originalId: 'kitchen' }).join('\n');
    expect(e2).toMatch(/комнаты room99 нет/);
    expect(e2).toMatch(/начинается с «s»/);
  });
});

describe('store devices', () => {
  test('save: отправляет post/devicesEdit с baseVersion и ждёт devicesEditSuccess', async () => {
    const { store, send } = setup();
    const p = store.dispatch('devices/save', { action: 'delete', id: 'kitchen' });
    await flushPromises();
    expect(send).toHaveBeenCalledWith({
      type: 'post', request: 'devicesEdit', name: 'igumen',
      payload: { action: 'delete', id: 'kitchen', baseVersion: 'v1' },
    });
    await store.dispatch('devices/handleResponse', { request: 'devicesEditSuccess', payload: { ok: true, what: 'удалено' } });
    await expect(p).resolves.toMatchObject({ what: 'удалено' });
  });

  test('ошибка CONFLICT отклоняет правку с кодом и перезапрашивает описание', async () => {
    const { store, send } = setup();
    const p = store.dispatch('devices/save', { action: 'delete', id: 'kitchen' });
    await flushPromises();
    await store.dispatch('devices/handleError', { message: 'конфликт', code: 'CONFLICT' });
    await expect(p).rejects.toMatchObject({ code: 'CONFLICT' });
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith({ type: 'get', request: 'devices', name: 'igumen', payload: {} });
  });

  test('без описания save отклоняется; ошибка без ожидания — всплывающее сообщение', async () => {
    const { store, popup } = setup({ withManifest: false });
    await expect(store.dispatch('devices/save', { action: 'rooms', rooms: {} })).rejects.toMatchObject({ code: 'NOT_LOADED' });
    await store.dispatch('devices/handleError', { message: 'Node-RED не подключён', code: 'NODERED_OFFLINE' });
    expect(popup).toHaveBeenCalledWith(expect.objectContaining({ message: 'Node-RED не подключён' }));
  });

  test('getters: комнаты из config, pointOwners, rawById', () => {
    const { store } = setup();
    expect(store.getters['devices/rooms'].room01._note).toBe('x');
    expect(store.getters['devices/pointOwners']['system|room01|relay01']).toBe('kitchen');
    expect(store.getters['devices/rawById']('kitchen')).toEqual(KITCHEN);
  });
});

describe('DeviceList', () => {
  test('карточки, переход в редактор, нет описания — подсказка', async () => {
    const { store } = setup();
    const $router = router();
    const w = mount(DeviceList, { global: { plugins: [store], mocks: { $store: store, $router } } });
    expect(w.find('[data-test="device-kitchen"]').text()).toContain('Кухня');
    expect(w.findAll('.device-point')).toHaveLength(2);
    await w.find('[data-test="device-kitchen"]').trigger('click');
    expect($router.push).toHaveBeenCalledWith('/devices/kitchen');

    store.commit('devices/SET', { manifest: null });
    await flushPromises();
    expect(w.find('[data-test="no-manifest"]').exists()).toBe(true);
  });

  test('рабочая копия и замечания показаны отдельно', async () => {
    const { store } = setup();
    store.commit('devices/SET', { manifest: manifest({ source: 'lastGood', warnings: ['файл испорчен', 'опечатка'] }) });
    const w = mount(DeviceList, { global: { plugins: [store], mocks: { $store: store, $router: router() } } });
    expect(w.find('[data-test="last-good"]').text()).toContain('файл испорчен');
    expect(w.find('[data-test="warnings"]').text()).toContain('Замечания разбора: 1');
  });

  test('комнаты: новая room02, сохранение с прежними полями', async () => {
    const { store, send } = setup();
    const w = mount(DeviceList, { global: { plugins: [store], mocks: { $store: store, $router: router() } } });
    expect(w.find('[data-test="save-rooms"]').attributes('disabled')).toBeDefined();
    await w.find('[data-test="add-room"]').trigger('click');
    const inputs = w.findAll('.device-room-row input');
    await inputs[2].setValue('Спальня');
    await w.find('[data-test="save-rooms"]').trigger('click');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      request: 'devicesEdit',
      payload: { action: 'rooms', baseVersion: 'v1', rooms: {
        room01: { title: 'Кухня', group: '', _note: 'x' },
        room02: { title: 'Спальня', group: '' },
      } },
    }));
  });
});

describe('DeviceEditor', () => {
  const mountEditor = (store, deviceId, $router = router()) =>
    mount(DeviceEditor, { props: { deviceId }, global: { plugins: [store], mocks: { $store: store, $router } } });

  test('правка: название меняется, остальное сохраняется как было', async () => {
    const { store, send } = setup();
    const $router = router();
    const w = mountEditor(store, 'kitchen', $router);
    expect(w.find('[data-test="id"]').element.value).toBe('kitchen');
    await w.find('[data-test="title"]').setValue('Кухня, датчик');
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    const payload = send.mock.calls.at(-1)[0].payload;
    expect(payload).toMatchObject({ action: 'edit', id: 'kitchen', baseVersion: 'v1' });
    expect(payload.device).toEqual({ ...KITCHEN, title: 'Кухня, датчик' });
    await store.dispatch('devices/handleResponse', { request: 'devicesEditSuccess', payload: { ok: true } });
    await flushPromises();
    expect($router.push).toHaveBeenCalledWith('/devices');
  });

  test('новое устройство: проверка до отправки, потом add', async () => {
    const { store, send } = setup();
    const w = mountEditor(store, null);
    await w.find('[data-test="save"]').trigger('click');
    expect(w.find('[data-test="errors"]').text()).toMatch(/id устройства/);
    expect(send).not.toHaveBeenCalled();

    await w.find('[data-test="id"]').setValue('bedroom');
    await w.find('[data-test="topic"]').setValue('zigbee2mqtt/bedroom');
    await w.find('[data-test="room"]').setValue('room01');
    await w.find('[data-test="item-0"]').setValue('humidity01');
    await w.find('[data-test="path-0"]').setValue('humidity');
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(send.mock.calls.at(-1)[0].payload).toEqual({
      action: 'add', baseVersion: 'v1',
      device: { id: 'bedroom', topic: 'zigbee2mqtt/bedroom', room: 'room01', points: [{ item_name: 'humidity01', path: 'humidity' }] },
    });
  });

  test('INVALID от Node-RED: сообщение и замечания в форме', async () => {
    const { store } = setup();
    const w = mountEditor(store, 'kitchen');
    await w.find('[data-test="title"]').setValue('X');
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    await store.dispatch('devices/handleError', { message: 'нет', code: 'INVALID', warnings: ['точка relay01: повтор'] });
    await flushPromises();
    const text = w.find('[data-test="errors"]').text();
    expect(text).toContain('Node-RED не принял');
    expect(text).toContain('точка relay01: повтор');
  });

  test('JSON-режим: правка текста уходит как есть', async () => {
    const { store, send } = setup();
    const w = mountEditor(store, 'kitchen');
    await w.find('[data-test="mode-json"]').trigger('click');
    const json = JSON.parse(w.find('[data-test="json"]').element.value);
    expect(json).toEqual(KITCHEN);
    await w.find('[data-test="json"]').setValue(JSON.stringify({ ...KITCHEN, timeoutSec: 600 }));
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(send.mock.calls.at(-1)[0].payload.device.timeoutSec).toBe(600);
  });

  test('выход с несохранёнными правками — предупреждение; удаление с подтверждением', async () => {
    const { store, send } = setup();
    const $router = router();
    const w = mountEditor(store, 'kitchen', $router);
    await w.find('[data-test="title"]').setValue('Другое');
    await w.find('[data-test="back"]').trigger('click');
    expect(w.find('[data-test="leave-warning"]').exists()).toBe(true);
    expect($router.push).not.toHaveBeenCalled();

    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    await w.find('[data-test="delete"]').trigger('click');
    await flushPromises();
    expect(send.mock.calls.at(-1)[0].payload).toEqual({ action: 'delete', id: 'kitchen', baseVersion: 'v1' });
    confirm.mockRestore();
  });

  test('устройство изменили в Node-RED, пока открыт редактор: предупреждение, второе сохранение — запись', async () => {
    const { store, send } = setup();
    const w = mountEditor(store, 'kitchen');
    await w.find('[data-test="title"]').setValue('Моё название');
    const changed = { ...KITCHEN, timeoutSec: 900 };
    store.commit('devices/SET', { manifest: manifest({ version: 'v2', config: { ...manifest().config, devices: [changed] } }) });
    await flushPromises();
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-test="errors"]').text()).toContain('изменилось в Node-RED');
    expect(send).not.toHaveBeenCalled();
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(send.mock.calls.at(-1)[0].payload).toMatchObject({ action: 'edit', baseVersion: 'v2', device: { title: 'Моё название' } });
  });

  test('неизвестное устройство — «не найдено»', () => {
    const { store } = setup();
    const w = mountEditor(store, 'ghost');
    expect(w.find('[data-test="not-found"]').exists()).toBe(true);
  });
});
