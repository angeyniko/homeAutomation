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

function mountProfile({ profile = PROFILE, fail = null, connected = true, connectedAt = Date.now() - 125000 } = {}) {
  const fetchProfile = jest.fn(async () => {
    if (fail) throw Object.assign(new Error(fail.message), { code: fail.code });
    return profile;
  });
  const logout = jest.fn(async () => {});
  const ws = { connected, connectedAt };
  const store = createStore({
    modules: {
      auth: {
        namespaced: true,
        state: () => ({ user: { username: 'ivan' }, level: 3, dID: 'igumen', expiresAt: Date.UTC(2026, 11, 24, 12, 0) }),
        getters: { mustChangePassword: () => false, tokenExpiresAt: (s) => s.expiresAt },
        actions: { fetchProfile, logout },
      },
      websocket: {
        namespaced: true,
        state: () => ws,
        getters: { isConnected: (s) => s.connected, connectedAt: (s) => s.connectedAt, serverUrl: () => 'ws://127.0.0.1:9202' },
        mutations: { SET(s, v) { Object.assign(s, v); } },
      },
    },
  });
  const w = mount(AppProfile, { global: { plugins: [store] } });
  return { w, store, fetchProfile, logout };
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
});
