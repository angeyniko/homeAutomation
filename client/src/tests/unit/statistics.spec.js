// Статистика в приложении: модель (utils/statisticsModel.js), модуль store, график, форма записи
// параметра, экран «Статистика», флаг features от сервера, кнопка графика у регулятора.
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { mount, flushPromises } from '@vue/test-utils';
import { createStore } from 'vuex';
import statisticsModule from '@/store/modules/statistics';
import serviceModule from '@/store/modules/service';
import regulatorsModule from '@/store/modules/regulators';
import StatisticsChart from '@/components/StatisticsChart.vue';
import StatisticsParamForm from '@/components/StatisticsParamForm.vue';
import StatisticsScreen from '@/components/StatisticsScreen.vue';
import RegulatorList from '@/components/RegulatorList.vue';
import {
  describeRule, seriesOptions, buildPanels, demandBands, niceTicks, timeTicks, nearest, describeEvent, rangeOf,
  ruleToServer, setpointKeyOf, groupByRoom, formatValue,
} from '@/utils/statisticsModel';
import { CONFIG, POINTS, titleOf, unitOf } from './scenarioFixtures';

const T = 1_800_000_000;

describe('модель', () => {
  test('описание правила', () => {
    expect(describeRule(null)).toBe('не записывается');
    expect(describeRule({ mode: 'change', threshold: 0.5, heartbeatMin: 60 }, '°C')).toBe('при изменении на 0,5 °C, без изменений — раз в 1 ч');
    expect(describeRule({ mode: 'change', threshold: 0, heartbeatMin: 0 })).toBe('при любом изменении');
    expect(describeRule({ mode: 'interval', intervalMin: 1440, agg: 'max', condition: { mode: 'home' }, enabled: false }))
      .toBe('раз в сутки (максимум), по условию (выключено)');
  });

  test('уставка параметра, серии и группы по комнатам', () => {
    expect(setpointKeyOf('dTemp02')).toBe('sTemp02');
    const stat = { params: { 'room01|dTemp01': { room: 'room01', item: 'dTemp01' } }, regulators: { bed: { enabled: true } } };
    const opts = seriesOptions(stat, POINTS, { bed: { id: 'bed', title: 'Спальня', room: 'room02', measure: { points: [{ room: 'room02', item: 'dTemp02' }] } } });
    expect(opts.map((o) => [o.key, o.title, o.unit])).toEqual([
      ['room01|dTemp01', 'Температура в зале', '°C'],
      ['reg|bed|measured', 'Спальня: измерено', '°C'],
      ['reg|bed|demand', 'Спальня: работа', ''],
      ['reg|bed|setpoint', 'Спальня: уставка', '°C'],
    ]);
    expect(groupByRoom(opts).map((g) => g.title)).toEqual(['Гостиная', 'Котельная']);
  });

  test('панели по единицам и полосы работы регулятора', () => {
    const { panels, bands } = buildPanels([
      { key: 'a|t', unit: '°C', points: [] }, { key: 'a|h', unit: '%', points: [] }, { key: 'a|t2', unit: '°C', points: [] },
      { key: 'reg|x|demand', points: [[T, 1], [T + 60, 1], [T + 120, 0], [T + 180, -1]] },
    ]);
    expect(panels.map((p) => [p.unit, p.series.map((s) => [s.key, s.colorIndex])])).toEqual([
      ['°C', [['a|t', 0], ['a|t2', 2]]], ['%', [['a|h', 1]]],
    ]);
    expect(bands).toEqual([{ from: T, to: T + 120, kind: 'heat' }, { from: T + 180, to: T + 240, kind: 'cool' }]);
    expect(demandBands([])).toEqual([]);
  });

  test('шкалы, ближайшая точка, значения, события, период', () => {
    expect(niceTicks(19.3, 22.8).ticks).toEqual([19, 20, 21, 22, 23]);
    expect(timeTicks(T - 86400, T)[0].label).toMatch(/^\d\d:\d\d$/);
    expect(nearest([[1, 'a'], [10, 'b'], [20, 'c']], 14)).toEqual([10, 'b']);
    expect(nearest([], 1)).toBeNull();
    expect(formatValue(21.46, '°C')).toBe('21,5 °C');
    expect(formatValue(null)).toBe('—');
    expect(describeEvent({ type: 'notification', title: 'Кухня: Протечка', value: 'ON', text: 'есть' })).toBe('Кухня: Протечка — сработало (есть)');
    expect(describeEvent({ type: 'command', title: 'Спальня: Уставка', value: '22', source: 'telegram' })).toBe('Спальня: Уставка — 22 (Telegram)');
    expect(rangeOf('week', null, T * 1000)).toEqual({ from: T - 7 * 86400, to: T });
    const c = rangeOf('custom', { from: '2027-01-01', to: '2027-01-02' }, Date.UTC(2027, 5, 1));
    expect(c.to - c.from).toBe(2 * 86400 - 1);
  });

  test('правило для сервера', () => {
    expect(ruleToServer('room01', 'dTemp01', { mode: 'interval', intervalMin: '15', agg: 'bad', threshold: '-1', heartbeatMin: 60 }))
      .toEqual({ room: 'room01', item: 'dTemp01', enabled: true, mode: 'interval', threshold: 0, heartbeatMin: 60, intervalMin: 15, agg: 'avg', condition: null });
  });
});

// ── Store ───────────────────────────────────────────────────────────────
function makeStore({ level = 2, features = { statistics: true }, regulators = {} } = {}) {
  const sent = [];
  const popup = jest.fn();
  const push = jest.fn();
  const store = createStore({
    modules: {
      statistics: statisticsModule,
      service: serviceModule,
      regulators: regulatorsModule,
      websocket: { namespaced: true, actions: { send: (_, m) => { sent.push(m); return null; } } },
      popup: { namespaced: true, actions: { show: (_, p) => popup(p) } },
      config: { namespaced: true, getters: { getConfig: () => () => CONFIG } },
      sortParams: { namespaced: true, getters: { getSensorTitle: () => titleOf, getUnit: () => unitOf } },
    },
    getters: { dID: () => 'igumen', level: () => level },
  });
  store.commit('statistics/RESET');
  store.commit('service/SET_FEATURES', features);
  store.commit('regulators/SET_DATA', { settings: {}, regulators });
  const gets = (request) => sent.filter((m) => m.type === 'get' && (!request || m.request === request));
  const posts = () => sent.filter((m) => m.type === 'post').map((m) => m.payload);
  const respond = (request, payload) => store.dispatch('statistics/handleResponse', { type: 'response', request, payload });
  const mountIt = (component, props = {}, route = { query: {} }) => mount(component, {
    props,
    global: { plugins: [store], mocks: { $store: store, $router: { push }, $route: route }, stubs: { ScenarioCondition: true } },
  });
  return { store, sent, gets, posts, respond, popup, push, mountIt };
}

const CONFIG_STAT = {
  version: 2,
  params: { 'room01|dTemp01': { room: 'room01', item: 'dTemp01', enabled: true, mode: 'change', threshold: 0.5, heartbeatMin: 60, intervalMin: 5, agg: 'avg', condition: null } },
  regulators: {},
  events: { notifications: true, scenarios: true, regulators: true, modes: true, commands: true, connection: true },
  views: [{ id: 'v1', title: 'Климат', series: ['room01|dTemp01'], period: 'week', events: [] }],
};

describe('store statistics', () => {
  test('флаг features: выключено — запросов нет, query отклоняется', async () => {
    const { store, gets } = makeStore({ features: {} });
    expect(store.getters['statistics/enabled']).toBe(false);
    await store.dispatch('statistics/request');
    expect(gets()).toEqual([]);
    await expect(store.dispatch('statistics/query', { series: ['a'] })).rejects.toThrow('выключена');
    store.commit('service/SET_FEATURES', { statistics: true });
    expect(store.getters['statistics/enabled']).toBe(true);
    store.commit('service/RESET');
    expect(store.getters['statistics/enabled']).toBe(false);
  });

  test('конфигурация, query по reqId, ошибка запроса, сохранение', async () => {
    const { store, gets, posts, respond } = makeStore();
    await respond('statisticsConfig', { config: CONFIG_STAT, settings: { flushSec: 180 } });
    expect(store.getters['statistics/ruleOf']('room01', 'dTemp01').threshold).toBe(0.5);
    expect(store.getters['statistics/settings']).toEqual({ flushSec: 180 });

    const q = store.dispatch('statistics/query', { series: ['room01|dTemp01'], period: 'day' });
    const { reqId } = gets('statisticsQuery')[0].payload;
    await respond('statisticsQuery', { reqId, series: [], from: 1, to: 2 });
    await expect(q).resolves.toMatchObject({ from: 1, to: 2 });

    const q2 = store.dispatch('statistics/events', {});
    await store.dispatch('statistics/handleError', { request: 'statisticsEventsError', payload: { message: 'нет' } });
    await expect(q2).rejects.toThrow('нет');

    const s = store.dispatch('statistics/save', { action: 'events', configData: { modes: false } });
    await flushPromises();
    expect(posts()).toEqual([{ action: 'events', configData: { modes: false } }]);
    await respond('statisticsConfigSuccess', { action: 'events', id: null });
    await expect(s).resolves.toEqual({ action: 'events', id: null });

    const s2 = store.dispatch('statistics/save', { action: 'param', configData: {} });
    await flushPromises();
    await store.dispatch('statistics/handleError', { request: 'statisticsConfigError', payload: { message: 'плохо', code: 'BAD_PARAM' } });
    await expect(s2).rejects.toMatchObject({ message: 'плохо', code: 'BAD_PARAM' });
  });

  test('выход: ожидающие запросы отклоняются', async () => {
    const { store } = makeStore();
    const q = store.dispatch('statistics/query', { series: ['a'] });
    store.commit('statistics/RESET');
    await expect(q).rejects.toThrow('Сессия завершена');
  });
});

// ── График ──────────────────────────────────────────────────────────────
describe('StatisticsChart', () => {
  const series = [
    { key: 'room01|dTemp01', title: 'Температура', unit: '°C', points: [[T - 3600, 21, 20.5, 21.5], [T - 1800, 22, 21.8, 22.4]] },
    { key: 'room01|dHum01', title: 'Влажность', unit: '%', points: [[T - 3600, 45, 45, 45]] },
    { key: 'reg|bed|demand', title: 'работа', unit: '', points: [[T - 3600, 1], [T - 1800, 0]] },
  ];

  test('панели, линия, полоса разброса, полоса нагрева, отметка события, подсказка', async () => {
    const w = mount(StatisticsChart, { props: { series, events: [{ ts: T - 600, type: 'mode', title: 'Режимы', value: 'eco' }], from: T - 7200, to: T } });
    await flushPromises();
    expect(w.findAll('[data-test^="panel-"]')).toHaveLength(2);
    expect(w.findAll('.stat-line')).toHaveLength(2);
    expect(w.findAll('.stat-range')).toHaveLength(1);
    expect(w.find('.stat-dot').exists()).toBe(true); // одна точка влажности
    expect(w.findAll('.stat-band--heat')).toHaveLength(1);
    expect(w.findAll('[data-test="event-mark"]')).toHaveLength(1);
    expect(w.find('svg').attributes('aria-label')).toContain('Температура, Влажность');
    w.vm.hoverT = T - 3500;
    await flushPromises();
    const tip = w.find('[data-test="tip"]').text();
    expect(tip).toContain('Температура: 21 °C');
    expect(tip).toContain('нагрев');
  });

  test('нет данных — подпись', async () => {
    const w = mount(StatisticsChart, { props: { series: [{ key: 'a|b', title: 'A', unit: '', points: [] }], from: T - 100, to: T } });
    await flushPromises();
    expect(w.text()).toContain('Нет данных за период');
  });
});

// ── Форма записи параметра ──────────────────────────────────────────────
describe('StatisticsParamForm', () => {
  test('новый параметр: «раз в N минут» → param; «не записывать» → deleteParam', async () => {
    const { mountIt, posts, respond, store } = makeStore();
    const w = mountIt(StatisticsParamForm, { room: 'room01', item: 'dHum01', title: 'Влажность', unit: '%', canEdit: true });
    expect(w.text()).toContain('не записывается');
    await w.find('[data-test="mode-interval"]').trigger('click');
    await w.find('[data-test="interval-15"]').trigger('click');
    await w.find('[data-test="agg-max"]').trigger('click');
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(posts()[0]).toEqual({
      action: 'param',
      configData: { room: 'room01', item: 'dHum01', enabled: true, mode: 'interval', threshold: 0.5, heartbeatMin: 60, intervalMin: 15, agg: 'max', condition: null },
    });
    await respond('statisticsConfigSuccess', { action: 'param', id: 'room01|dHum01' });
    await flushPromises();
    expect(w.emitted('saved')).toHaveLength(1);

    await w.setProps({ rule: store.getters['statistics/ruleOf']('room01', 'dTemp01') || CONFIG_STAT.params['room01|dTemp01'] });
    await w.find('[data-test="mode-off"]').trigger('click');
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(posts()[1]).toEqual({ action: 'deleteParam', configData: { room: 'room01', item: 'dHum01' } });
  });

  test('условие: пустая группа — ошибка, без отправки', async () => {
    const { mountIt, posts } = makeStore();
    const w = mountIt(StatisticsParamForm, { room: 'room01', item: 'dTemp01', canEdit: true });
    await w.find('[data-test="mode-change"]').trigger('click');
    await w.find('[data-test="with-condition"]').setValue(true);
    await w.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(w.find('[data-test="error"]').text()).toContain('Пустая группа');
    expect(posts()).toEqual([]);
  });

  test('уровень 1 — только описание', () => {
    const { mountIt } = makeStore({ level: 1 });
    const w = mountIt(StatisticsParamForm, { room: 'room01', item: 'dTemp01', rule: CONFIG_STAT.params['room01|dTemp01'], unit: '°C' });
    expect(w.text()).toContain('при изменении на 0,5 °C');
    expect(w.find('[data-test="save"]').exists()).toBe(false);
  });
});

// ── Экран ───────────────────────────────────────────────────────────────
describe('StatisticsScreen', () => {
  async function open(opts = {}, route = { query: {} }) {
    const ctx = makeStore(opts);
    await ctx.respond('statisticsConfig', { config: CONFIG_STAT, settings: { flushSec: 180, retention: { rawDays: 30, m5Days: 365, h1Days: 1825, eventsDays: 365 } } });
    const w = ctx.mountIt(StatisticsScreen, {}, route);
    await flushPromises();
    return { ...ctx, w };
  }
  const answer = async (ctx, kind, payload) => {
    const last = ctx.gets(kind).at(-1);
    await ctx.respond(kind, { reqId: last.payload.reqId, ...payload });
    await flushPromises();
  };

  test('выключено на сервере', async () => {
    const { w } = await open({ features: {} });
    expect(w.find('[data-test="disabled"]').exists()).toBe(true);
  });

  test('выбор параметра → запрос за сутки → график и журнал', async () => {
    const ctx = await open();
    const { w, gets } = ctx;
    expect(gets('statisticsConfig')).toHaveLength(1);
    expect(gets('statisticsEvents')).toHaveLength(1); // журнал — сразу
    expect(gets('statisticsQuery')).toHaveLength(0);  // график — когда выбраны параметры
    await w.find('[data-test="pick-room01|dTemp01"]').setValue(true);
    const q = gets('statisticsQuery').at(-1).payload;
    expect(q).toMatchObject({ series: ['room01|dTemp01'], events: true });
    expect(q.to - q.from).toBe(86400);
    await answer(ctx, 'statisticsQuery', { from: q.from, to: q.to, resolution: 'raw', series: [{ key: 'room01|dTemp01', unit: '°C', points: [[q.to - 60, 21, 21, 21]] }], events: [] });
    expect(w.find('[data-test="chart"]').exists()).toBe(true);
    expect(w.find('[data-test="resolution"]').text()).toContain('все записанные значения');
    await answer(ctx, 'statisticsEvents', { events: [{ ts: q.to - 100, type: 'mode', title: 'Режимы', value: 'eco', text: 'Эко' }] });
    expect(w.find('[data-test="journal"]').text()).toContain('Режимы — eco (Эко)');
  });

  test('адрес с series и period; сохранённый график; новый график', async () => {
    const ctx = await open({}, { query: { series: 'room01|dTemp01', period: 'week' } });
    const { w, gets, posts } = ctx;
    const q = gets('statisticsQuery').at(-1).payload;
    expect(q.to - q.from).toBe(7 * 86400);
    await w.find('[data-test="period-month"]').trigger('click');
    expect(gets('statisticsQuery').at(-1).payload.to - gets('statisticsQuery').at(-1).payload.from).toBe(31 * 86400);
    await w.find('[data-test="view-v1"]').trigger('click');
    expect(gets('statisticsQuery').at(-1).payload.series).toEqual(['room01|dTemp01']);
    await w.find('[data-test="view-title"]').setValue('Новый');
    await w.find('[data-test="save-view"]').trigger('click');
    await flushPromises();
    expect(posts()[0]).toMatchObject({ action: 'view', configData: { title: 'Новый', series: ['room01|dTemp01'], period: 'week' } });
  });

  test('настройки (уровень 2): события и регуляторы', async () => {
    const ctx = await open({ regulators: { bed: { id: 'bed', title: 'Спальня', room: 'room02' } } });
    const { w, posts } = ctx;
    await w.find('[data-test="settings-toggle"]').trigger('click');
    await w.find('[data-test="event-modes"]').setValue(false);
    await flushPromises();
    expect(posts()[0]).toEqual({ action: 'events', configData: { modes: false } });
    await ctx.respond('statisticsConfigSuccess', {});
    await w.find('[data-test="reg-bed"]').setValue(true);
    await flushPromises();
    expect(posts()[1]).toEqual({ action: 'regulator', configData: { id: 'bed', enabled: true } });
  });

  test('уровень 1: настроек нет', async () => {
    const { w } = await open({ level: 1 });
    expect(w.find('[data-test="settings-toggle"]').exists()).toBe(false);
    expect(w.find('[data-test="save-view"]').exists()).toBe(false);
  });
});

describe('RegulatorList: график работы', () => {
  test('запись не включена — включить и открыть график; выключена статистика — кнопки нет', async () => {
    const reg = { id: 'bed', title: 'Спальня', room: 'room02', kind: 'temperature', enabled: true, mode: 'active', measure: { points: [] }, setpoint: { value: 21 }, heat: null, cool: null, offsets: {} };
    const ctx = makeStore({ level: 3, regulators: { bed: reg } });
    const w = ctx.mountIt(RegulatorList);
    await flushPromises();
    const b = w.find('[data-test="chart-bed"]');
    expect(b.text()).toContain('Записывать работу');
    await b.trigger('click');
    await flushPromises();
    expect(ctx.posts().at(-1)).toEqual({ action: 'regulator', configData: { id: 'bed', enabled: true } });
    await ctx.respond('statisticsConfigSuccess', {});
    await flushPromises();
    expect(ctx.push).toHaveBeenCalledWith({ path: '/statistics', query: { series: 'reg|bed|measured,reg|bed|setpoint,reg|bed|demand' } });
    w.unmount();

    const off = makeStore({ level: 3, features: {}, regulators: { bed: reg } });
    const w2 = off.mountIt(RegulatorList);
    await flushPromises();
    expect(w2.find('[data-test="chart-bed"]').exists()).toBe(false);
    w2.unmount();
  });
});
