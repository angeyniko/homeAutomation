// Регуляторы в приложении: модель (utils/regulatorModel.js), модуль store и экраны
// RegulatorList / RegulatorEditor с настоящим модулем store.
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { mount, flushPromises } from '@vue/test-utils';
import { createStore } from 'vuex';
import regulatorsModule from '@/store/modules/regulators';
import RegulatorList from '@/components/RegulatorList.vue';
import RegulatorEditor from '@/components/RegulatorEditor.vue';
import {
  fromTemplate, toEditor, fromEditor, validateDraft, describeRegulator, describeState, DEFAULT_SETTINGS, channelsFor,
} from '@/utils/regulatorModel';
import { CONFIG as BASE, titleOf, unitOf } from './scenarioFixtures';
import { pointOptions } from '@/utils/scenarioModel';

const P = (room, item) => ({ room, item });
const CONFIG = {
  ...BASE,
  room02: {
    ...BASE.room02,
    sensors: { ...BASE.room02.sensors, dTemp03: { value: 20, type: 'num' } },
    setpoints: { ...BASE.room02.setpoints, sCurSetpoint02: { value: 22, type: 'num' } },
    system: { ...BASE.room02.system, aHeat02: { value: false, type: 'bool' } },
  },
};
const POINTS = pointOptions(CONFIG, { titleOf, unitOf });

const REG = {
  id: 'bedroom', title: 'Котельная: тепло', room: 'room02', kind: 'temperature', enabled: true, mode: 'active', priority: 60,
  measure: { points: [P('room02', 'dTemp02'), P('room02', 'dTemp03')], aggregate: 'avg', staleSec: 1800, minValid: 1 },
  setpoint: { point: P('room02', 'sTemp02') }, limits: {}, offsets: { periods: { night: -2 }, modes: { eco: -1 } },
  deadband: 0.3, periodSec: 60, season: 'object', heat: { switch: P('room02', 'aHeat02') }, cool: null, onNoData: 'hold', options: {},
};

describe('модель', () => {
  test('шаблон «термостат»: датчики комнаты, её уставка, выход — уставка устройства со сдвигом; режим «Тест»', () => {
    const r = fromTemplate('thermostat', POINTS);
    expect(r.room).toBe('room01');
    expect(r.mode).toBe('test');
    expect(r.measure.points).toEqual([P('room01', 'dTemp01')]);
    expect(r.heat.target).toMatchObject({ algorithm: 'shift', min: 16, max: 28 });
    const reg = fromTemplate('relay', POINTS.filter((p) => p.room === 'room02'));
    expect(reg.setpoint).toEqual({ point: P('room02', 'sTemp02') });
    expect(reg.heat.switch).toEqual(P('room02', 'aHeat02'));
  });

  test('шаблоны влажности: датчики влажности, уставка числом, межсезонье; каналы «Увлажнение» и «Осушение»', () => {
    const ex = fromTemplate('exhaust', POINTS);
    expect(ex).toMatchObject({ kind: 'humidity', room: 'room01', season: 'transition', deadband: 5, setpoint: { value: 60 }, heat: null,
      measure: { points: [P('room01', 'dHum01')] }, cool: { switch: P('room01', 'sLamp01') } });
    const hu = fromTemplate('humidifier', POINTS);
    expect(hu).toMatchObject({ setpoint: { value: 45 }, cool: null, heat: { switch: P('room01', 'sLamp01') } });
    expect(channelsFor('humidity').map((c) => c.title)).toEqual(['Увлажнение', 'Осушение / вентиляция']);
    expect(describeRegulator(ex, POINTS, DEFAULT_SETTINGS)[2]).toBe('Осушение / вентиляция: включает Гостиная · Свет (уставка)');
    expect(describeState({ enabled: true, demand: 'cool', measured: 71, mode: 'active', setpoint: { base: 60, value: 60, parts: [] } }, 'humidity').line)
      .toBe('71 % → 60 · осушение');
    const d = toEditor(ex);
    d.cool.enabled = false;
    expect(validateDraft(d)).toBe('Включите увлажнение или осушение');
  });

  test('черновик ↔ сервер: каналы, уставка числом, пустые смещения отброшены', () => {
    const d = toEditor(REG);
    expect(d.heat.enabled).toBe(true);
    expect(d.cool.enabled).toBe(false);
    d.setpointKind = 'value';
    d.setpointValue = 21.5;
    d.offsets.modes.guard = 0;
    d.cool = { enabled: true, switch: null, target: { algorithm: 'follow', min: 16, max: 30, step: 1, gain: 1, integralMin: 30, maxStep: 2, point: P('room02', 'sCurSetpoint02') }, mode: { point: P('room02', 'aPump01'), value: 'cool' } };
    const out = fromEditor(d);
    expect(out.setpoint).toEqual({ value: 21.5 });
    expect(out.offsets).toEqual({ periods: { night: -2 }, modes: { eco: -1 } });
    expect(out.cool).toEqual({
      target: { point: P('room02', 'sCurSetpoint02'), algorithm: 'follow', min: 16, max: 30, step: 1, gain: 1, maxStep: 2 },
      mode: { point: P('room02', 'aPump01'), value: 'cool' },
    });
    expect(fromEditor(toEditor(REG))).toMatchObject({ heat: { switch: P('room02', 'aHeat02') }, cool: null, setpoint: REG.setpoint });
  });

  test('проверка черновика', () => {
    const ok = toEditor(REG);
    expect(validateDraft(ok)).toBe('');
    expect(validateDraft({ ...ok, title: ' ' })).toMatch(/название/);
    expect(validateDraft({ ...ok, measure: { ...ok.measure, points: [] } })).toMatch(/датчик/);
    expect(validateDraft({ ...ok, measure: { ...ok.measure, points: [P('room02', 'dTemp02'), P('room02', 'dTemp02')] } })).toMatch(/дважды/);
    expect(validateDraft({ ...ok, heat: { ...ok.heat, enabled: false } })).toMatch(/нагрев или охлаждение/);
    expect(validateDraft({ ...ok, heat: { enabled: true, switch: { room: '', item: '' }, target: null, mode: null } })).toMatch(/выключатель/);
    expect(validateDraft({ ...ok, limits: { min: 25, max: 20 } })).toMatch(/Пределы/);
  });

  test('описание и состояние', () => {
    const lines = describeRegulator(REG, POINTS, DEFAULT_SETTINGS);
    expect(lines[0]).toBe('Измеряет среднее по 2 датчикам: Котельная · Температура, Котельная · dTemp03');
    expect(lines[1]).toBe('Поддерживает: Котельная · Уставка ± 0,3 (ночь −2, Эко −1)');
    expect(lines[2]).toBe('Нагрев: включает Котельная · aHeat02');
    const st = { enabled: true, demand: 'heat', measured: 21.45, mode: 'active', setpoint: { base: 22, value: 20, parts: [{ what: 'Ночь', delta: -2 }] } };
    expect(describeState(st).line).toBe('21,45 °C → 20 (22 −2 Ночь) · нагрев');
    expect(describeState({ ...st, noData: true, used: 0, total: 2 })).toMatchObject({ problem: true, line: 'нет данных датчиков (свежих 0 из 2)' });
    expect(describeState({ enabled: false }).line).toBe('выключен');
    expect(describeState(null).line).toBe('нет данных о работе');
  });
});

function setup({ level = 3, regulators = { bedroom: REG }, runtime } = {}) {
  const sent = [];
  const popup = jest.fn();
  const push = jest.fn();
  const store = createStore({
    modules: {
      regulators: regulatorsModule,
      websocket: { namespaced: true, actions: { send: (_, m) => { sent.push(m); return null; } } },
      popup: { namespaced: true, actions: { show: (_, p) => popup(p) } },
      config: { namespaced: true, getters: { getConfig: () => () => CONFIG } },
      sortParams: { namespaced: true, getters: { getSensorTitle: () => titleOf, getUnit: () => unitOf } },
    },
    getters: { dID: () => 'igumen', level: () => level },
  });
  store.commit('regulators/RESET');
  store.commit('regulators/SET_DATA', { settings: {}, regulators });
  if (runtime) store.commit('regulators/SET_RUNTIME', runtime);
  const posts = () => sent.filter((m) => m.type === 'post').map((m) => m.payload);
  const gets = () => sent.filter((m) => m.type === 'get').map((m) => m.request);
  const reply = (payload) => store.dispatch('regulators/handleResponse', { type: 'response', request: 'regulatorsSuccess', payload });
  const fail = (payload) => store.dispatch('regulators/handleError', payload);
  const mountIt = (component, props = {}) => mount(component, {
    props,
    global: { plugins: [store], mocks: { $store: store, $router: { push } } },
  });
  return { store, posts, gets, reply, fail, popup, push, mountIt };
}

describe('RegulatorList', () => {
  afterEach(() => jest.useRealTimers());

  test('регулятор с состоянием с сервера, ошибка ссылок; запросы регуляторов и состояния', async () => {
    const runtime = {
      season: 'winter',
      regulators: [{ id: 'bedroom', enabled: true, mode: 'active', demand: 'heat', measured: 21, setpoint: { base: 22, value: 22, parts: [] } }],
      regulatorsInvalid: {},
    };
    const { mountIt, gets } = setup({ runtime });
    const w = mountIt(RegulatorList);
    await flushPromises();
    expect(gets()).toEqual(['regulators', 'scenariosState']);
    const card = w.find('[data-test="regulator-bedroom"]');
    expect(card.find('[data-test="state"]').text()).toBe('21 °C → 22 · нагрев');
    expect(card.find('[data-test="state"]').classes()).toContain('regulator-state--heat');
    expect(w.find('[data-test="season-line"]').text()).toContain('зима');
    w.vm.$store.commit('regulators/SET_RUNTIME', { ...runtime, regulatorsInvalid: { bedroom: ['точка room02/aHeat02 не найдена'] } });
    await flushPromises();
    expect(w.find('[data-test="invalid"]').text()).toContain('не найдена');
    w.unmount();
  });

  test('включение — enable; шаблон → /regulators/new; уровень 2 — без правки', async () => {
    const { mountIt, posts, reply, push } = setup();
    const w = mountIt(RegulatorList);
    await w.find('[data-test="toggle"]').setValue(false);
    expect(posts()).toEqual([{ action: 'enable', configData: { id: 'bedroom', enabled: false } }]);
    await reply({ action: 'enable', id: 'bedroom' });
    await w.find('[data-test="new"]').trigger('click');
    await w.find('[data-test="template-ac"]').trigger('click');
    expect(push).toHaveBeenCalledWith({ path: '/regulators/new', query: { template: 'ac' } });
    w.unmount();
    const ro = setup({ level: 2 }).mountIt(RegulatorList);
    expect(ro.find('[data-test="new"]').exists()).toBe(false);
    expect(ro.find('[data-test="toggle"]').exists()).toBe(false);
    expect(ro.find('[data-test="settings"]').exists()).toBe(false);
    ro.unmount();
  });

  test('сезон «авто»: нужен датчик улицы; сохранение settings', async () => {
    const { mountIt, posts, reply } = setup();
    const w = mountIt(RegulatorList);
    await w.find('[data-test="settings"]').trigger('click');
    await w.find('[data-test="season-auto"]').trigger('click');
    await w.find('[data-test="season-point"]').setValue('room02|dTemp03');
    await w.find('[data-test="save-settings"]').trigger('click');
    await flushPromises();
    expect(posts()[0]).toEqual({ action: 'settings', configData: expect.objectContaining({
      season: 'auto', seasonAuto: { point: P('room02', 'dTemp03'), heatBelow: 12, coolAbove: 20 },
      periods: DEFAULT_SETTINGS.periods,
    }) });
    await reply({ action: 'settings' });
    w.unmount();
  });
});

describe('RegulatorEditor', () => {
  test('новый из шаблона: сохранение — create, затем к списку', async () => {
    const { mountIt, posts, reply, push } = setup();
    const w = mountIt(RegulatorEditor, { template: 'relay' });
    await flushPromises();
    expect(w.find('[data-test="mode-test"]').classes()).toContain('active');
    expect(w.find('[data-test="summary"]').text()).toContain('Измеряет: Гостиная · Температура в зале');
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(posts()[0]).toMatchObject({ action: 'create', configData: { room: 'room01', mode: 'test', heat: { switch: P('room01', 'sLamp01') } } });
    await reply({ action: 'create', id: 'x' });
    await flushPromises();
    expect(push).toHaveBeenCalledWith('/regulators');
  });

  test('правка: смещение периода и режима, канал охлаждения; ошибка сервера на экране', async () => {
    const { mountIt, posts, fail } = setup();
    const w = mountIt(RegulatorEditor, { regulatorId: 'bedroom' });
    await flushPromises();
    await w.find('[data-test="period-morning"]').setValue('1');
    await w.find('[data-test="mode-guard"]').setValue('-5');
    const cool = w.find('[data-test="channel-cool"]');
    await cool.find('[data-test="enabled"]').setValue(true);
    await cool.find('[data-test="use-target"]').setValue(true);
    await cool.find('[data-test="target"]').setValue('room02|sCurSetpoint02');
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    const cfg = posts()[0].configData;
    expect(posts()[0].action).toBe('edit');
    expect(cfg.offsets).toEqual({ periods: { night: -2, morning: 1 }, modes: { eco: -1, guard: -5 } });
    expect(cfg.cool).toEqual({ target: expect.objectContaining({ point: P('room02', 'sCurSetpoint02'), algorithm: 'follow' }) });
    await fail({ message: 'Неверный регулятор: точка не найдена', code: 'BAD_REGULATOR' });
    await flushPromises();
    expect(w.find('[data-test="error"]').text()).toContain('точка не найдена');
  });

  test('проверка до отправки; удаление в два нажатия; не найден', async () => {
    const { mountIt, posts, reply } = setup();
    const w = mountIt(RegulatorEditor, { regulatorId: 'bedroom' });
    await flushPromises();
    await w.find('[data-test="title"]').setValue('');
    await w.find('[data-test="save"]').trigger('click');
    expect(w.find('[data-test="error"]').text()).toBe('Введите название');
    expect(posts()).toEqual([]);
    await w.find('[data-test="delete"]').trigger('click');
    expect(posts()).toEqual([]);
    await w.find('[data-test="delete"]').trigger('click');
    expect(posts()).toEqual([{ action: 'delete', configData: { id: 'bedroom' } }]);
    await reply({ action: 'delete', id: 'bedroom' });
    const nf = setup().mountIt(RegulatorEditor, { regulatorId: 'none' });
    await flushPromises();
    expect(nf.find('[data-test="not-found"]').exists()).toBe(true);
  });
});
