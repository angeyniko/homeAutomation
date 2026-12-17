// Оповещения Node-RED: store/modules/messages.js, карточки MessageToasts, журнал MessageLog,
// маршрутизация type: 'message' в модуле websocket.
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { createStore } from 'vuex';
import { mount, flushPromises } from '@vue/test-utils';
import messages, { toItem } from '@/store/modules/messages';
import websocket from '@/store/modules/websocket';
import MessageToasts from '@/components/MessageToasts.vue';
import MessageLog from '@/components/MessageLog.vue';

const msg = (id, severity, message, time, extra = {}) => ({
  type: 'message', request: 'notify', name: 'igumen', time,
  payload: { id, level: 1, severity, message, source: 'nodered', ...extra },
});

function setup({ dID = 'igumen' } = {}) {
  const send = jest.fn().mockResolvedValue(null);
  const store = createStore({
    modules: {
      messages,
      websocket: { namespaced: true, actions: { send: (_, m) => send(m) } },
      config: { namespaced: true, getters: { getConfig: () => () => ({ room01: { title: 'Гостиная' } }) } },
    },
    getters: { dID: () => dID },
  });
  store.commit('messages/RESET');
  const incoming = (m) => store.dispatch('messages/handleIncoming', m);
  return { store, send, incoming };
}

beforeEach(() => { localStorage.clear(); jest.useFakeTimers(); });
afterEach(() => jest.useRealTimers());

describe('store messages', () => {
  test('toItem: важность по умолчанию info, без текста — null', () => {
    expect(toItem(msg('1', 'strange', 'Текст', 't'))).toMatchObject({ id: '1', severity: 'info', message: 'Текст' });
    expect(toItem({ payload: { severity: 'alarm' } })).toBeNull();
  });

  test('живое сообщение → журнал, карточка, непрочитанное; чужой dID и не notify — пропуск', async () => {
    const { store, incoming } = setup();
    await incoming(msg('a', 'warning', 'Нет связи с устройством «Датчик»', '2026-12-17T10:00:00.000Z', { room: 'room01' }));
    await incoming({ ...msg('x', 'alarm', 'чужое', '2026-12-17T10:00:01.000Z'), name: 'dacha' });
    await incoming({ ...msg('y', 'alarm', 'не notify', '2026-12-17T10:00:02.000Z'), request: 'telegramIn' });
    expect(store.getters['messages/list'].map((m) => m.id)).toEqual(['a']);
    expect(store.getters['messages/toasts'].map((m) => m.id)).toEqual(['a']);
    expect(store.getters['messages/unreadCount']).toBe(1);
  });

  test('карточки: warning закрывается сама через 12 с, alarm висит; не больше 4', async () => {
    const { store, incoming } = setup();
    await incoming(msg('w', 'warning', 'w', '2026-12-17T10:00:00.000Z'));
    await incoming(msg('al', 'alarm', 'al', '2026-12-17T10:00:01.000Z'));
    jest.advanceTimersByTime(12000);
    expect(store.getters['messages/toasts'].map((m) => m.id)).toEqual(['al']);
    for (let i = 0; i < 5; i++) await incoming(msg(`i${i}`, 'alarm', 'x', `2026-12-17T10:01:0${i}.000Z`));
    expect(store.getters['messages/toasts']).toHaveLength(4);
    expect(store.getters['messages/toasts'][0].id).toBe('i4');
  });

  test('история: request → get/messages; ответ — в журнал без карточек, повторы не дублируются', async () => {
    const { store, send, incoming } = setup();
    await store.dispatch('messages/request');
    expect(send).toHaveBeenCalledWith({ type: 'get', request: 'messages', name: 'igumen' });
    await incoming(msg('b', 'ok', 'Связь восстановлена', '2026-12-17T10:05:00.000Z'));
    const handled = await store.dispatch('messages/handleResponse', {
      type: 'response', request: 'messages',
      payload: { items: [msg('a', 'warning', 'Нет связи', '2026-12-17T10:00:00.000Z'), msg('b', 'ok', 'Связь восстановлена', '2026-12-17T10:05:00.000Z')] },
    });
    expect(handled).toBe(true);
    expect(store.getters['messages/list'].map((m) => m.id)).toEqual(['b', 'a']); // новые сверху
    expect(store.getters['messages/toasts'].map((m) => m.id)).toEqual(['b']);
    expect(store.getters['messages/loaded']).toBe(true);
    expect(await store.dispatch('messages/handleResponse', { request: 'config' })).toBe(false);
  });

  test('прочитано: markAllRead запоминает время в localStorage; после перезагрузки — не непрочитанное', async () => {
    const { store, incoming } = setup();
    await incoming(msg('a', 'warning', 'x', '2026-12-17T10:00:00.000Z'));
    await store.dispatch('messages/markAllRead');
    expect(store.getters['messages/unreadCount']).toBe(0);
    expect(store.getters['messages/toasts']).toEqual([]);
    expect(localStorage.getItem('messagesRead:igumen')).toBe('2026-12-17T10:00:00.000Z');

    const again = setup();
    await again.store.dispatch('messages/handleResponse', { request: 'messages', payload: { items: [
      msg('a', 'warning', 'x', '2026-12-17T10:00:00.000Z'), msg('n', 'alarm', 'новое', '2026-12-17T11:00:00.000Z'),
    ] } });
    expect(again.store.getters['messages/unreadCount']).toBe(1);
  });

  test('RESET (выход) очищает журнал и таймеры', async () => {
    const { store, incoming } = setup();
    await incoming(msg('a', 'info', 'x', '2026-12-17T10:00:00.000Z'));
    store.commit('messages/RESET');
    expect(store.getters['messages/list']).toEqual([]);
    jest.advanceTimersByTime(10000); // таймер карточки не сработает на пустом состоянии
    expect(store.getters['messages/toasts']).toEqual([]);
  });
});

describe('компоненты', () => {
  test('MessageToasts: карточка с важностью и текстом, × закрывает, нажатие ведёт в журнал', async () => {
    const { store, incoming } = setup();
    const push = jest.fn();
    await incoming(msg('a', 'alarm', 'Протечка в котельной', '2026-12-17T10:00:00.000Z', { title: 'Протечка' }));
    const w = mount(MessageToasts, { global: { plugins: [store], mocks: { $store: store, $router: { push }, $route: { name: 'Home' } } } });
    const card = w.find('[data-test="toast"]');
    expect(card.classes()).toContain('message-toast--alarm');
    expect(card.attributes('role')).toBe('alert');
    expect(card.text()).toContain('Тревога');
    expect(card.text()).toContain('Протечка в котельной');
    await card.find('.message-toast-body').trigger('click');
    expect(push).toHaveBeenCalledWith('/messages');
    await w.find('[data-test="toast-close"]').trigger('click');
    expect(w.findAll('[data-test="toast"]')).toHaveLength(0);
  });

  test('MessageLog: новые сверху, фильтр по важности, место из config, при открытии — прочитано', async () => {
    const { store, send, incoming } = setup();
    await incoming(msg('a', 'info', 'Справка', '2026-12-17T09:00:00.000Z'));
    await incoming(msg('b', 'warning', 'Нет связи', '2026-12-17T10:00:00.000Z', { room: 'room01', item_name: 'dTemp01' }));
    await incoming(msg('c', 'alarm', 'Тревога!', '2026-12-17T11:00:00.000Z'));
    await store.dispatch('messages/handleResponse', { request: 'messages', payload: { items: [] } });
    const w = mount(MessageLog, { global: { plugins: [store], mocks: { $store: store } } });
    await flushPromises();
    expect(send).toHaveBeenCalledWith({ type: 'get', request: 'messages', name: 'igumen' });
    const rows = () => w.findAll('[data-test="message"]').map((r) => r.text());
    expect(rows()[0]).toContain('Тревога!');
    expect(rows()[1]).toContain('Гостиная · dTemp01');
    expect(w.findAll('.message-item--new')).toHaveLength(3);
    expect(store.getters['messages/unreadCount']).toBe(0);
    expect(store.getters['messages/toasts']).toEqual([]);
    await w.find('[data-test="filter-warning"]').trigger('click');
    expect(rows()).toHaveLength(2);
    await w.find('[data-test="filter-alarm"]').trigger('click');
    expect(rows()).toHaveLength(1);
  });
});

describe('websocket: type message', () => {
  test('сообщение notify → messages/handleIncoming, не config', async () => {
    const handleIncoming = jest.fn();
    const handleValueUpdate = jest.fn();
    const store = createStore({
      modules: {
        websocket,
        messages: { namespaced: true, actions: { handleIncoming: (_, m) => handleIncoming(m) } },
        config: { namespaced: true, actions: { handleValueUpdate } },
        log: { namespaced: true, actions: { addError: jest.fn() } },
      },
      getters: { dID: () => 'igumen' },
    });
    const m = msg('a', 'warning', 'Нет связи', '2026-12-17T10:00:00.000Z');
    await store.dispatch('websocket/handleMessage', { data: JSON.stringify(m) });
    expect(handleIncoming).toHaveBeenCalledWith(m);
    expect(handleValueUpdate).not.toHaveBeenCalled();
  });
});
