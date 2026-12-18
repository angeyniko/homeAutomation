// src/tests/unit/CameraGrid.spec.js
// Вкладка камер: запрос списка, подписка на видимые карточки, полный экран, отписка при уходе.
// В jsdom нет IntersectionObserver — компонент подписывается на все карточки.

jest.mock('@/store/modules/logger', () => ({
  info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn(),
  isInfoEnabled: () => false, isDevEnabled: () => false, isErrorEnabled: () => false,
}));

import { mount } from '@vue/test-utils';
import { createStore } from 'vuex';
import video from '@/store/modules/video';
import cameraAlerts from '@/store/modules/cameraAlerts';
import CameraGrid from '@/components/CameraGrid.vue';

function setup(cameras = [{ id: 'cam01', title: 'Ворота', previewIntervalMs: 5000 }, { id: 'cam02', title: 'Двор', previewIntervalMs: 5000 }], level = 2) {
  const send = jest.fn().mockResolvedValue(null);
  const store = createStore({
    modules: {
      video,
      cameraAlerts,
      websocket: { namespaced: true, actions: { send: (_, m) => send(m) } },
      popup: { namespaced: true, actions: { show: jest.fn() } },
    },
    getters: { dID: () => 'igumen', level: () => level },
  });
  store.commit('video/SET_CAMERAS', cameras);
  const wrapper = mount(CameraGrid, {
    global: { plugins: [store], mocks: { $store: store }, stubs: { teleport: true } },
  });
  const subscriptions = () => send.mock.calls.map(([m]) => m).filter((m) => m.request === 'videoSubscribe').map((m) => m.payload);
  return { store, send, wrapper, subscriptions };
}

describe('CameraGrid', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('при открытии запрашивает список камер и подписывается на миниатюры всех карточек', async () => {
    const { send, wrapper, subscriptions } = setup();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ request: 'videoCameras' }));
    jest.advanceTimersByTime(300);
    await Promise.resolve();
    expect(subscriptions()).toEqual([{ cameras: ['cam01', 'cam02'], full: null }]);
    expect(wrapper.findAll('.camera-card')).toHaveLength(2);
  });

  test('карточка показывает кадр и время; без кадра — ожидание', async () => {
    const { store, wrapper } = setup();
    expect(wrapper.text()).toContain('Ожидание кадра');
    await store.dispatch('video/handleSnapshot', { cameraId: 'cam01', image: 'QUJD', mimeType: 'image/jpeg', size: 3, timestamp: Date.now() });
    await wrapper.vm.$nextTick();
    expect(wrapper.find('img.camera-thumb').attributes('src')).toBe('data:image/jpeg;base64,QUJD');
  });

  test('клик по камере — полный экран (full), закрытие — обратно к миниатюрам', async () => {
    const { wrapper, subscriptions } = setup();
    jest.advanceTimersByTime(300);
    await wrapper.findAll('.camera-card')[1].trigger('click');
    await Promise.resolve();
    expect(subscriptions().at(-1)).toEqual({ cameras: ['cam01', 'cam02'], full: 'cam02' });
    wrapper.vm.closeFull();
    await Promise.resolve();
    expect(subscriptions().at(-1)).toEqual({ cameras: ['cam01', 'cam02'], full: null });
  });

  test('уход с вкладки — пустая подписка', async () => {
    const { wrapper, subscriptions } = setup();
    jest.advanceTimersByTime(300);
    wrapper.unmount();
    await Promise.resolve();
    expect(subscriptions().at(-1)).toEqual({ cameras: [], full: null });
  });

  test('устаревший кадр — карточка «нет сигнала»', async () => {
    const { store, wrapper } = setup();
    await store.dispatch('video/handleSnapshot', { cameraId: 'cam01', image: 'QUJD', mimeType: 'image/jpeg', size: 3, timestamp: Date.now() - 60000 });
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('.camera-card')[0].classes()).toContain('camera-card--offline');
  });

  test('камер нет — текст пустого состояния', () => {
    const { wrapper } = setup([]);
    expect(wrapper.text()).toContain('Камеры не настроены');
  });
});

describe('CameraGrid — движение в кадре (иконка 🔔 и экран настроек)', () => {
  const sent = (send, request) => send.mock.calls.map(([m]) => m).filter((m) => m.request === request);
  const reply = (store, payload, request = 'cameraAlerts') =>
    store.dispatch('cameraAlerts/handleResponse', { type: 'response', request, payload });

  test('запрашивает настройки; иконка появляется с ответом и показывает, что включено', async () => {
    const { store, send, wrapper } = setup();
    expect(sent(send, 'cameraAlerts')).toHaveLength(1);
    expect(wrapper.find('[data-test="camera-alerts"]').exists()).toBe(false);
    await reply(store, { items: { cam01: { notify: true, photo: false, video: false, modes: ['guard'] } } });
    await wrapper.vm.$nextTick();
    const icons = wrapper.findAll('[data-test="camera-alerts"]');
    expect(icons[0].attributes('title')).toBe('уведомление (с условиями)');
    expect(icons[0].classes()).toContain('camera-alert-btn--on');
    expect(icons[1].attributes('title')).toBe('видео'); // нет записи — по умолчанию только видео
  });

  test('клик по иконке открывает экран, а не полный экран камеры; изменение уходит на сервер при закрытии', async () => {
    jest.useRealTimers();
    const { store, send, wrapper, subscriptions } = setup();
    await reply(store, { items: {} });
    await wrapper.vm.$nextTick();
    await wrapper.findAll('[data-test="camera-alerts"]')[1].trigger('click');
    expect(store.getters['cameraAlerts/editor']).toEqual({ open: true, cameraId: 'cam02' });
    expect(subscriptions().some((s) => s.full)).toBe(false);
    await wrapper.find('[data-test="alert-photo"]').setValue(true);
    await wrapper.find('[data-test="alert-video"]').setValue(false);
    await wrapper.find('[data-test="nmode-guard"]').trigger('click');
    expect(wrapper.find('[data-test="actions-hint"]').text()).toContain('скриншот');
    await wrapper.find('.setpoint-close').trigger('click');
    const post = sent(send, 'cameraAlerts').find((m) => m.type === 'post');
    expect(post.payload).toEqual({
      cameraId: 'cam02',
      settings: { notify: false, photo: true, video: false, channel: 'telegram', message: '', modes: ['guard'], intervals: [], periods: [] },
    });
    await reply(store, { cameraId: 'cam02', delivered: 1 }, 'cameraAlertsSuccess');
    expect(store.getters['cameraAlerts/editor'].open).toBe(false);
  });

  test('без изменений — ничего не отправляется; канал показывается только с уведомлением', async () => {
    const { store, send, wrapper } = setup();
    await reply(store, { items: {} });
    await wrapper.vm.$nextTick();
    await wrapper.findAll('[data-test="camera-alerts"]')[0].trigger('click');
    expect(wrapper.find('[data-test="channel-web"]').exists()).toBe(false);
    await wrapper.find('[data-test="alert-notify"]').setValue(true);
    expect(wrapper.find('[data-test="channel-web"]').exists()).toBe(true);
    await wrapper.find('[data-test="alert-notify"]').setValue(false);
    await wrapper.find('.setpoint-close').trigger('click');
    expect(sent(send, 'cameraAlerts').filter((m) => m.type === 'post')).toHaveLength(0);
  });

  test('уровень 1 — только просмотр: переключатели недоступны, закрытие ничего не шлёт', async () => {
    const { store, send, wrapper } = setup(undefined, 1);
    await reply(store, { items: {} });
    await wrapper.vm.$nextTick();
    await wrapper.findAll('[data-test="camera-alerts"]')[0].trigger('click');
    expect(wrapper.find('[data-test="readonly"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="alert-video"]').attributes('disabled')).toBeDefined();
    await wrapper.find('.setpoint-close').trigger('click');
    expect(sent(send, 'cameraAlerts').filter((m) => m.type === 'post')).toHaveLength(0);
  });

  test('все действия выключены — подсказка, условия скрыты', async () => {
    const { store, wrapper } = setup();
    await reply(store, { items: { cam01: { notify: false, photo: false, video: false } } });
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('[data-test="camera-alerts"]')[0].text()).toBe('🔕');
    await wrapper.findAll('[data-test="camera-alerts"]')[0].trigger('click');
    expect(wrapper.find('[data-test="actions-hint"]').text()).toContain('ничего не отправляет');
    expect(wrapper.find('[data-test="add-interval"]').exists()).toBe(false);
  });

  test('ошибка сервера при сохранении — сообщение, настройки перезапрашиваются', async () => {
    jest.useRealTimers();
    const { store, send, wrapper } = setup();
    await reply(store, { items: {} });
    await wrapper.vm.$nextTick();
    await wrapper.findAll('[data-test="camera-alerts"]')[0].trigger('click');
    await wrapper.find('[data-test="alert-photo"]').setValue(true);
    await wrapper.find('.setpoint-close').trigger('click');
    await store.dispatch('cameraAlerts/handleError', { message: 'Камера не найдена', code: 'CAMERA_NOT_FOUND' });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent(send, 'cameraAlerts').filter((m) => m.type === 'get')).toHaveLength(2);
  });
});
