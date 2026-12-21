// ИК-коды передатчика: store devices (ir, irAction, ошибки) и экран DeviceIr; кнопка «ИК-коды» в списке.
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { createStore } from 'vuex';
import { mount, flushPromises } from '@vue/test-utils';
import devices from '@/store/modules/devices';
import DeviceIr from '@/components/DeviceIr.vue';
import DeviceList from '@/components/DeviceList.vue';

const MANIFEST = {
  version: 'v1', source: 'file', warnings: [],
  rooms: { room02: { title: 'Спальня', group: '' } },
  devices: [
    { id: 'ac', title: 'Кондиционер', topic: 'zigbee2mqtt/ufo_r11', room: 'room02', ir: true, points: [
      { request: 'system', room: 'room02', item_name: 'aAcPower', type: 'bool', writable: true, ir: ['power_on', 'power_off'] },
      { request: 'setpoints', room: 'room02', item_name: 'sAcTemp', type: 'num', writable: true, ir: ['temp22', 'temp23'] },
    ] },
    { id: 'th', title: 'Датчик', topic: 'zigbee2mqtt/th', room: 'room02', points: [{ request: 'sensors', room: 'room02', item_name: 'dTemp02', type: 'num' }] },
  ],
  config: { dID: 'igumen', rooms: { room02: { title: 'Спальня' } }, devices: [] },
};

function setup() {
  const sent = [];
  const push = jest.fn();
  const store = createStore({
    modules: {
      devices,
      websocket: { namespaced: true, actions: { send: (_, m) => { sent.push(m); return null; } } },
      popup: { namespaced: true, actions: { show: jest.fn() } },
    },
    getters: { dID: () => 'igumen' },
  });
  store.commit('devices/RESET');
  store.commit('devices/SET', { manifest: MANIFEST, notInManifest: [] });
  const posts = () => sent.filter((m) => m.type === 'post').map((m) => m.payload);
  const answer = (payload) => store.dispatch('devices/handleResponse', { type: 'response', request: 'devicesIr', payload });
  const mountIt = (component, props = {}) => mount(component, { props, global: { plugins: [store], mocks: { $store: store, $router: { push } } } });
  return { store, sent, posts, answer, push, mountIt };
}

describe('DeviceIr', () => {
  test('коды по точкам, выученные отмечены, лишние — «Без точки»; при открытии — list', async () => {
    const { mountIt, posts, answer } = setup();
    const w = mountIt(DeviceIr, { deviceId: 'ac' });
    expect(posts()).toEqual([{ action: 'list' }]);
    await answer({ state: 'list', codes: { ac: ['power_on', 'swing'] } });
    expect(w.find('[data-test="group-aAcPower"]').text()).toContain('power_off');
    expect(w.find('[data-test="code-power_on"] [data-test="state"]').text()).toBe('✓ выучен');
    expect(w.find('[data-test="code-power_on"] [data-test="learn"]').text()).toBe('Переучить');
    expect(w.find('[data-test="code-power_off"] [data-test="state"]').text()).toBe('не выучен');
    expect(w.find('[data-test="code-power_off"] [data-test="send"]').exists()).toBe(false);
    expect(w.find('[data-test="group-extra"]').text()).toContain('swing');
  });

  test('обучение: learn → ожидание с отменой → выучен; timeout — ошибка', async () => {
    const { mountIt, posts, answer } = setup();
    const w = mountIt(DeviceIr, { deviceId: 'ac' });
    await answer({ state: 'list', codes: { ac: [] } });
    await w.find('[data-test="code-temp22"] [data-test="learn"]').trigger('click');
    expect(posts()[1]).toEqual({ action: 'learn', device: 'ac', code: 'temp22' });
    await answer({ action: 'learn', state: 'waiting', device: 'ac', code: 'temp22', until: '2026-12-21T10:01:00.000Z', codes: { ac: [] } });
    expect(w.find('[data-test="waiting"]').text()).toContain('«temp22»');
    expect(w.find('[data-test="code-temp23"] [data-test="learn"]').attributes('disabled')).toBeDefined();
    await answer({ action: 'learn', state: 'saved', device: 'ac', code: 'temp22', codes: { ac: ['temp22'] } });
    expect(w.find('[data-test="waiting"]').exists()).toBe(false);
    expect(w.find('[data-test="message"]').text()).toBe('Код «temp22» выучен.');
    expect(w.find('[data-test="code-temp22"] [data-test="state"]').text()).toBe('✓ выучен');

    await w.find('[data-test="code-temp23"] [data-test="learn"]').trigger('click');
    await answer({ action: 'learn', state: 'waiting', device: 'ac', code: 'temp23', codes: { ac: ['temp22'] } });
    await w.find('[data-test="cancel"]').trigger('click');
    expect(posts().at(-1)).toEqual({ action: 'cancel', device: 'ac' });
    await answer({ action: 'learn', state: 'timeout', device: 'ac', code: 'temp23', error: 'Код не получен', codes: { ac: ['temp22'] } });
    expect(w.find('[data-test="error"]').text()).toBe('Код не получен');
  });

  test('проверить, удалить в два нажатия, свой код, ошибка сервера', async () => {
    const { store, mountIt, posts, answer } = setup();
    const w = mountIt(DeviceIr, { deviceId: 'ac' });
    await answer({ state: 'list', codes: { ac: ['power_on'] } });
    await w.find('[data-test="code-power_on"] [data-test="send"]').trigger('click');
    expect(posts().at(-1)).toEqual({ action: 'send', device: 'ac', code: 'power_on' });
    await w.find('[data-test="code-power_on"] [data-test="delete"]').trigger('click');
    expect(posts()).toHaveLength(2);
    await w.find('[data-test="code-power_on"] [data-test="delete"]').trigger('click');
    expect(posts().at(-1)).toEqual({ action: 'delete', device: 'ac', code: 'power_on' });

    await w.find('[data-test="new-code"]').setValue('swing on');
    await w.find('[data-test="learn-new"]').trigger('click');
    expect(w.find('[data-test="error"]').text()).toMatch(/Имя кода/);
    await w.find('[data-test="new-code"]').setValue('swing_on');
    await w.find('[data-test="learn-new"]').trigger('click');
    expect(posts().at(-1)).toEqual({ action: 'learn', device: 'ac', code: 'swing_on' });

    await store.dispatch('devices/handleIrError', { message: 'Node-RED объекта не подключён', code: 'NODERED_OFFLINE' });
    await flushPromises();
    expect(w.find('[data-test="error"]').text()).toBe('Node-RED объекта не подключён');
  });

  test('не ИК-передатчик, не найдено; уход во время обучения — отмена', async () => {
    const { mountIt, posts, answer } = setup();
    expect(mountIt(DeviceIr, { deviceId: 'th' }).find('[data-test="not-ir"]').exists()).toBe(true);
    expect(mountIt(DeviceIr, { deviceId: 'nope' }).find('[data-test="not-found"]').exists()).toBe(true);
    const w = mountIt(DeviceIr, { deviceId: 'ac' });
    await answer({ action: 'learn', state: 'waiting', device: 'ac', code: 'power_on', codes: { ac: [] } });
    w.unmount();
    expect(posts().at(-1)).toEqual({ action: 'cancel', device: 'ac' });
  });
});

describe('DeviceList', () => {
  test('у ИК-передатчика — кнопка «ИК-коды», карточку не открывает', async () => {
    const { mountIt, push } = setup();
    const w = mountIt(DeviceList);
    expect(w.find('[data-test="ir-th"]').exists()).toBe(false);
    await w.find('[data-test="ir-ac"]').trigger('click');
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith('/devices/ac/ir');
  });
});
