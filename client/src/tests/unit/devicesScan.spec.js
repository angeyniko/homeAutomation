// Поиск новых устройств: предложения (utils/deviceSuggest), store devices (scan, draft), экран DeviceScan,
// черновик в редакторе.
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { createStore } from 'vuex';
import { mount, flushPromises } from '@vue/test-utils';
import devices from '@/store/modules/devices';
import { suggestions } from '@/utils/deviceSuggest';
import DeviceScan from '@/components/DeviceScan.vue';
import DeviceEditor from '@/components/DeviceEditor.vue';

const MANIFEST = {
  version: 'v1', source: 'file', warnings: [],
  rooms: { room01: { title: 'Гостиная', group: '' }, room02: { title: 'Котельная', group: '' } },
  devices: [{ id: 'th_living', title: 'Датчик', topic: 'zigbee2mqtt/th_living', room: 'room01', points: [
    { request: 'sensors', room: 'room01', item_name: 'dTemp01', type: 'num' },
    { request: 'sensors', room: 'room01', item_name: 'dHum01', type: 'num' },
  ] }],
  config: { dID: 'igumen', rooms: { room01: { title: 'Гостиная' }, room02: { title: 'Котельная' } },
    devices: [{ id: 'th_living', topic: 'zigbee2mqtt/th_living', room: 'room01', points: [] }] },
};
const owners = { 'sensors|room01|dTemp01': 'th_living', 'sensors|room01|dHum01': 'th_living' };

const SCAN = {
  state: 'done', messages: 12, receivedAt: '2026-12-17T10:00:00.000Z', until: '2026-12-17T10:00:00.000Z',
  zigbee: { base: 'zigbee2mqtt', devices: [
    { ieee: '0x1', name: 'th_living', supported: true, interviewed: true, exposes: [] },
    { ieee: '0x2', name: 'th_bed', vendor: 'Aqara', model: 'WSDCGQ11LM', supported: true, interviewed: true, exposes: [
      { property: 'temperature', type: 'numeric', access: 1, unit: '°C' },
      { property: 'humidity', type: 'numeric', access: 1, unit: '%' },
      { property: 'battery', type: 'numeric', access: 1, unit: '%' },
      { property: 'voltage', type: 'numeric', access: 1, unit: 'mV' },
      { property: 'linkquality', type: 'numeric', access: 1 },
    ] },
    { ieee: '0x3', name: 'lamp hall', supported: true, interviewed: false, exposes: [
      { property: 'state', type: 'binary', access: 7, group: 'light', value_on: 'ON', value_off: 'OFF' },
      { property: 'brightness', type: 'numeric', access: 7, group: 'light' },
    ] },
    { ieee: '0x4', name: 'trv', supported: true, interviewed: true, exposes: [
      { property: 'current_heating_setpoint', type: 'numeric', access: 7, group: 'climate', value_min: 5, value_max: 30 },
      { property: 'local_temperature', type: 'numeric', access: 5, group: 'climate' },
      { property: 'occupancy', type: 'binary', access: 1, value_on: true, value_off: false },
    ] },
  ] },
  topics: [
    { topic: 'zigbee2mqtt/th_bed', count: 3, fields: [{ path: 'temperature', kind: 'number', value: 19.5 }] },
    { topic: 'tele/boiler/SENSOR', count: 2, fields: [
      { path: 'Time', kind: 'string', value: 't' },
      { path: 'ENERGY.Power', kind: 'number', value: 12 },
      { path: 'ENERGY.Current', kind: 'number', value: 0.1 },
    ] },
    { topic: 'stat/boiler/POWER', count: 1, kind: 'string', value: 'ON' },
    { topic: 'home/garage/door', count: 1, kind: 'number', value: 1 },
  ],
};

describe('deviceSuggest', () => {
  const found = () => suggestions(SCAN, { manifest: MANIFEST, pointOwners: owners, room: 'room01', existingIds: ['th_living'] });

  test('Zigbee: настроенные отдельно, точки по exposes, номера после занятых', () => {
    const f = found();
    expect(f.configuredZigbee).toEqual(['th_living']);
    expect(f.zigbee.map((s) => s.name)).toEqual(['th_bed', 'lamp hall', 'trv']);
    const bed = f.zigbee[0];
    expect(bed.subtitle).toBe('Aqara · WSDCGQ11LM');
    expect(bed.device).toEqual({ id: 'th_bed', title: 'th_bed', topic: 'zigbee2mqtt/th_bed', room: 'room01', points: [
      { path: 'temperature', item_name: 'dTemp02', decimals: 1, deadband: 0.2 },
      { path: 'humidity', item_name: 'dHum02', decimals: 0, deadband: 1 },
      { path: 'battery', item_name: 'dBat01', decimals: 0, deadband: 1, republishSec: 3600 },
    ] });
    expect(bed.skipped).toEqual(['voltage']); // мВ батареи — не напряжение сети; linkquality не показывается
  });

  test('Zigbee: свет — пара aLamp/sLamp с map и set; термостат — sTemp с номером своего dTemp и пределами', () => {
    const [, lamp, trv] = found().zigbee;
    expect(lamp.device.id).toBe('lamp_hall');
    expect(lamp.warnings[0]).toMatch(/interview/);
    expect(lamp.device.points).toEqual([
      { path: 'state', item_name: 'aLamp01', type: 'bool', map: { ON: true, OFF: false } },
      { path: 'state', request: 'setpoints', item_name: 'sLamp01', type: 'bool', map: { ON: true, OFF: false }, set: { field: 'state' } },
    ]);
    expect(lamp.skipped).toEqual(['brightness']);
    expect(trv.device.points).toEqual([
      { path: 'local_temperature', item_name: 'dTemp03', decimals: 1, deadband: 0.2 },
      { path: 'occupancy', item_name: 'dMove01', type: 'bool' },
      { path: 'current_heating_setpoint', request: 'setpoints', item_name: 'sTemp03', decimals: 1, min: 5, max: 30, set: { field: 'current_heating_setpoint' } },
    ]);
  });

  test('топики: Tasmota SENSOR и POWER (команда в cmnd), неизвестное значение — имя вручную; топик Zigbee не дублируется', () => {
    const { topics } = found();
    expect(topics.map((s) => s.topic)).toEqual(['tele/boiler/SENSOR', 'stat/boiler/POWER', 'home/garage/door']);
    const [sensor, power, door] = topics;
    expect(sensor.device).toMatchObject({ id: 'boiler', topic: 'tele/boiler/SENSOR', points: [
      { path: 'ENERGY.Power', item_name: 'dPower01' },
      { path: 'ENERGY.Current', item_name: 'dСurrent01' },
    ] });
    expect(sensor.skipped).toEqual(['Time']);
    expect(power.device.id).toBe('boiler_2');
    expect(power.device.points).toEqual([
      { item_name: 'aRelay01', type: 'bool', map: { ON: true, OFF: false } },
      { request: 'setpoints', item_name: 'sRelay01', type: 'bool', map: { ON: true, OFF: false }, set: { topic: 'cmnd/boiler/POWER' } },
    ]);
    expect(door.device.points).toEqual([{ item_name: '' }]);
    expect(door.warnings[0]).toMatch(/item_name/);
  });

  test('без результата — пусто; без комнаты — устройство без room', () => {
    expect(suggestions(null)).toEqual({ zigbee: [], topics: [], configuredZigbee: [] });
    expect(suggestions(SCAN, {}).zigbee[0].device.room).toBeUndefined();
  });
});

function setup() {
  const send = jest.fn().mockResolvedValue(null);
  const store = createStore({
    modules: {
      devices,
      websocket: { namespaced: true, actions: { send: (_, m) => send(m) } },
      popup: { namespaced: true, actions: { show: () => {} } },
    },
    getters: { dID: () => 'igumen' },
  });
  store.commit('devices/RESET');
  store.commit('devices/SET', { manifest: MANIFEST, notInManifest: [] });
  return { store, send };
}

describe('store devices: поиск', () => {
  test('start/stop/request → сообщения серверу; response/devicesScan → state; ошибка поиска', async () => {
    const { store, send } = setup();
    await store.dispatch('devices/startScan', { durationSec: 120 });
    expect(send).toHaveBeenLastCalledWith({ type: 'post', request: 'devicesScan', name: 'igumen', payload: { action: 'start', durationSec: 120 } });
    await store.dispatch('devices/stopScan');
    expect(send.mock.calls.at(-1)[0].payload).toEqual({ action: 'stop' });
    await store.dispatch('devices/requestScan');
    expect(send.mock.calls.at(-1)[0]).toMatchObject({ type: 'get', request: 'devicesScan' });
    expect(await store.dispatch('devices/handleResponse', { request: 'devicesScan', payload: SCAN })).toBe(true);
    expect(store.getters['devices/scan'].messages).toBe(12);
    await store.dispatch('devices/handleScanError', { code: 'NODERED_OFFLINE', message: 'нет' });
    expect(store.getters['devices/scanError'].code).toBe('NODERED_OFFLINE');
    store.commit('devices/RESET');
    expect(store.getters['devices/scan']).toBeNull();
  });
});

describe('DeviceScan', () => {
  const mountScan = (store, $router = { push: jest.fn() }) =>
    mount(DeviceScan, { global: { plugins: [store], mocks: { $store: store, $router } } });

  test('запуск поиска, ход, «Остановить»', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-17T10:00:00Z'));
    const { store, send } = setup();
    const w = mountScan(store);
    expect(w.find('[data-test="status"]').text()).toMatch(/не запускался/);
    await w.findAll('.notification-chips button')[2].trigger('click'); // 2 мин
    await w.find('[data-test="start"]').trigger('click');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ request: 'devicesScan', payload: { action: 'start', durationSec: 120 } }));
    store.commit('devices/SET_SCAN', { ...SCAN, state: 'running', until: '2026-12-17T10:01:00Z', topics: [], zigbee: null });
    await flushPromises();
    expect(w.find('[data-test="status"]').text()).toMatch(/осталось 60 с/);
    expect(w.find('[data-test="no-zigbee"]').exists()).toBe(true);
    await w.find('[data-test="stop"]').trigger('click');
    expect(send.mock.calls.at(-1)[0].payload).toEqual({ action: 'stop' });
    w.unmount();
    jest.useRealTimers();
  });

  test('найденное: карточки, «Добавить» → черновик в редакторе', async () => {
    const { store } = setup();
    store.commit('devices/SET_SCAN', SCAN);
    const $router = { push: jest.fn() };
    const w = mountScan(store, $router);
    await w.find('[data-test="room"]').setValue('room02');
    expect(w.findAll('.device-found')).toHaveLength(6);
    expect(w.find('[data-test="found-zigbee:0x2"]').text()).toContain('dTemp01'); // в room02 номера свои
    await w.find('[data-test="add-zigbee:0x2"]').trigger('click');
    expect($router.push).toHaveBeenCalledWith('/devices/new');
    expect(store.getters['devices/draft']).toMatchObject({ id: 'th_bed', room: 'room02' });

    const editor = mount(DeviceEditor, { props: { deviceId: null }, global: { plugins: [store], mocks: { $store: store, $router: { push: jest.fn() } } } });
    expect(editor.find('[data-test="from-scan"]').exists()).toBe(true);
    expect(editor.find('[data-test="id"]').element.value).toBe('th_bed');
    expect(editor.find('[data-test="item-0"]').element.value).toBe('dTemp01');
    expect(store.getters['devices/draft']).toBeNull(); // черновик забран
    await editor.find('[data-test="back"]').trigger('click');
    expect(editor.find('[data-test="leave-warning"]').exists()).toBe(true); // не сохранён — предупреждение
    w.unmount();
  });

  test('ошибка: Node-RED не подключён', async () => {
    const { store } = setup();
    const w = mountScan(store);
    await store.dispatch('devices/handleScanError', { code: 'NODERED_OFFLINE', message: 'x' });
    await flushPromises();
    expect(w.find('[data-test="scan-error"]').text()).toMatch(/не подключён/);
    w.unmount();
  });
});
