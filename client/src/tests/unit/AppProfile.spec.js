// src/tests/unit/AppProfile.spec.js
// Профиль: учётная запись, объект (dID), подключение (время и длительность), Telegram, выход.

import { mount, flushPromises } from '@vue/test-utils';
import { createStore } from 'vuex';
import AppProfile from '@/components/AppProfile.vue';

const mockPush = jest.fn();
jest.mock('vue-router', () => ({ useRouter: () => ({ push: mockPush }) }));

const PROFILE = {
  username: 'ivan', displayName: 'Иван', email: 'ivan@example.com', permissionLevel: 3,
  dID: 'igumen', dataSourceName: 'Игумен', mustChangePassword: false,
  telegram: { linked: true, username: 'ivan_tg', linkedAt: '2026-12-01T09:00:00Z' },
  createdAt: '2026-01-10T07:00:00Z', lastLoginAt: '2026-12-17T08:30:00Z',
};

function mountProfile({ profile = PROFILE, fail = null, connected = true, connectedAt = Date.now() - 125000, resetFail = null, level = 3 } = {}) {
  const fetchProfile = jest.fn(async () => {
    if (fail) throw Object.assign(new Error(fail.message), { code: fail.code });
    return profile;
  });
  const logout = jest.fn(async () => {});
  const resetOwnPassword = jest.fn(async () => {
    if (resetFail) throw Object.assign(new Error(resetFail.message), { code: resetFail.code });
  });
  const popup = jest.fn();
  const ws = { connected, connectedAt };
  const store = createStore({
    modules: {
      auth: {
        namespaced: true,
        state: () => ({ user: { username: 'ivan' }, level, dID: 'igumen', expiresAt: Date.UTC(2026, 11, 24, 12, 0) }),
        getters: { mustChangePassword: () => false, tokenExpiresAt: (s) => s.expiresAt },
        actions: { fetchProfile, logout, resetOwnPassword },
      },
      websocket: {
        namespaced: true,
        state: () => ws,
        getters: { isConnected: (s) => s.connected, connectedAt: (s) => s.connectedAt, serverUrl: () => 'ws://127.0.0.1:9202' },
        mutations: { SET(s, v) { Object.assign(s, v); } },
      },
      popup: { namespaced: true, actions: { show: (_, p) => popup(p) } },
    },
  });
  const w = mount(AppProfile, { global: { plugins: [store] } });
  return { w, store, fetchProfile, logout, resetOwnPassword, popup };
}

const text = (w, t) => w.find(`[data-test="${t}"]`).text();

describe('AppProfile', () => {
  test('плашки в стиле «Настроек»: учётная запись, объект, подключение, Telegram', async () => {
    const { w } = mountProfile();
    await flushPromises();
    expect(w.find('.settings-page .settings-container').exists()).toBe(true);
    expect(w.findAll('.settings-group-title').map((t) => t.text())).toEqual(['Учётная запись', 'Объект', 'Подключение', 'Telegram']);
    expect(text(w, 'username')).toBe('ivan');
    expect(text(w, 'display-name')).toBe('Иван');
    expect(text(w, 'email')).toBe('ivan@example.com');
    expect(text(w, 'level')).toBe('3 — администратор объекта');
    expect(text(w, 'last-login')).toBe('17.12.2026 11:30'); // МСК
    expect(text(w, 'did')).toBe('igumen');
    expect(text(w, 'did-name')).toBe('Игумен');
    expect(text(w, 'telegram-state')).toContain('привязан (@ivan_tg)');
  });

  test('подключение: состояние, время подключения и длительность, сервер, срок сессии', async () => {
    const { w } = mountProfile();
    await flushPromises();
    expect(text(w, 'conn-status')).toContain('подключено');
    expect(text(w, 'connected-at')).toMatch(/^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2} \(2 мин\)$/);
    expect(text(w, 'server')).toBe('ws://127.0.0.1:9202');
    expect(text(w, 'expires')).toContain('24.12.2026 15:00');
  });

  test('нет связи: данные сессии и пояснение; связь вернулась — профиль загружается снова', async () => {
    const { w, store, fetchProfile } = mountProfile({ fail: { code: 'NO_CONNECTION', message: 'x' }, connected: false });
    await flushPromises();
    expect(text(w, 'username')).toBe('ivan');
    expect(text(w, 'did')).toBe('igumen');
    expect(text(w, 'level')).toBe('3 — администратор объекта');
    expect(text(w, 'conn-status')).toContain('нет связи с сервером');
    expect(w.find('[data-test="connected-at"]').exists()).toBe(false);
    expect(text(w, 'profile-error')).toContain('нет связи с сервером');
    expect(w.find('[data-test="telegram"]').exists()).toBe(false);

    fetchProfile.mockImplementation(async () => PROFILE);
    store.commit('websocket/SET', { connected: true, connectedAt: Date.now() });
    await flushPromises();
    expect(fetchProfile).toHaveBeenCalledTimes(2);
    expect(w.find('[data-test="profile-error"]').exists()).toBe(false);
    expect(text(w, 'display-name')).toBe('Иван');
  });

  test('кнопка «Сменить пароль» ведёт на /change-password', async () => {
    const { w } = mountProfile();
    await w.find('[data-test="change-password"]').trigger('click');
    expect(mockPush).toHaveBeenCalledWith('/change-password');
  });

  test('выход: подтверждение, logout и переход на /login', async () => {
    const { w, logout } = mountProfile();
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    await w.find('[data-test="logout"]').trigger('click');
    await flushPromises();
    expect(logout).toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith('/login');
  });

  describe('сброс своего пароля', () => {
    afterEach(() => jest.restoreAllMocks());

    test('подтверждение → сброс → сообщение и переход на вход', async () => {
      jest.spyOn(window, 'confirm').mockReturnValue(true);
      const { w, resetOwnPassword, popup } = mountProfile({ profile: { ...PROFILE, hasDefaultPassword: true } });
      await flushPromises();
      expect(w.find('[data-test="reset-hint"]').exists()).toBe(true);
      await w.find('[data-test="reset-password"]').trigger('click');
      await flushPromises();
      expect(resetOwnPassword).toHaveBeenCalled();
      expect(popup).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      expect(mockPush).toHaveBeenCalledWith('/login');
    });

    test('отмена — ничего не происходит', async () => {
      jest.spyOn(window, 'confirm').mockReturnValue(false);
      const { w, resetOwnPassword } = mountProfile();
      await flushPromises();
      await w.find('[data-test="reset-password"]').trigger('click');
      expect(resetOwnPassword).not.toHaveBeenCalled();
    });

    test('нет пароля по умолчанию — кнопка выключена, пояснение', async () => {
      const { w } = mountProfile({ profile: { ...PROFILE, hasDefaultPassword: false } });
      await flushPromises();
      expect(w.find('[data-test="reset-password"]').attributes('disabled')).toBeDefined();
      expect(w.find('[data-test="no-default"]').text()).toContain('администратора');
    });

    test('ошибка сервера показывается, на вход не переходит', async () => {
      jest.spyOn(window, 'confirm').mockReturnValue(true);
      mockPush.mockClear();
      const { w } = mountProfile({ resetFail: { code: 'NO_DEFAULT_PASSWORD', message: 'Пароля по умолчанию нет' } });
      await flushPromises();
      await w.find('[data-test="reset-password"]').trigger('click');
      await flushPromises();
      expect(w.find('[data-test="reset-error"]').text()).toBe('Пароля по умолчанию нет');
      expect(mockPush).not.toHaveBeenCalledWith('/login');
    });
  });

  test('«Подключение» — с уровня 2; уровню 1 не показывается', async () => {
    const one = mountProfile({ level: 1, profile: { ...PROFILE, permissionLevel: 1 } });
    await flushPromises();
    expect(one.w.find('[data-test="connection"]').exists()).toBe(false);
    expect(one.w.find('[data-test="account"]').exists()).toBe(true);
    const two = mountProfile({ level: 2 });
    await flushPromises();
    expect(two.w.find('[data-test="connection"]').exists()).toBe(true);
  });
});
