// Пользователи объекта: store/modules/users и экран UserList (/users)
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { createStore } from 'vuex';
import { mount, flushPromises } from '@vue/test-utils';
import users from '@/store/modules/users';
import UserList from '@/components/UserList.vue';

const U = (over) => ({
  username: 'ivan', displayName: null, permissionLevel: 1, dID: 'igumen', disabled: false,
  mustChangePassword: false, hasDefaultPassword: true, telegram: { linked: false }, lastLoginAt: null, ...over,
});
const LIST = [
  U({ username: 'boss', permissionLevel: 3 }),
  U({ username: 'ivan' }),
  U({ username: 'old', hasDefaultPassword: false, permissionLevel: 2 }),
  U({ username: 'stranger', dID: 'dacha' }),
  U({ username: 'root', permissionLevel: 4 }),
];
const DS = [{ did: 'igumen', name: 'Игумен' }, { did: 'dacha', name: 'Дача' }];

function setup({ me = 'boss', level = 3 } = {}) {
  const send = jest.fn().mockResolvedValue(null);
  const popup = jest.fn();
  const store = createStore({
    modules: {
      users,
      websocket: { namespaced: true, actions: { send: (_, m) => send(m) } },
      popup: { namespaced: true, actions: { show: (_, p) => popup(p) } },
      auth: { namespaced: true, state: () => ({ user: { username: me } }) },
      service: { namespaced: true, getters: { passwordMinLength: () => 8 } },
    },
    getters: { dID: () => 'igumen', level: () => level },
  });
  store.commit('users/RESET');
  return { store, send, popup };
}
const reply = (store, request, payload = {}) => store.dispatch('users/handleResponse', { type: 'response', request, payload });
const fail = (store, request, code, message = 'x') => store.dispatch('users/handleError', { request, payload: { code, message } });

describe('store/users', () => {
  test('список: только свой объект; запрос — post/userConfigRequest', async () => {
    const { store, send } = setup();
    await store.dispatch('users/request');
    expect(send).toHaveBeenCalledWith({ type: 'post', request: 'userConfigRequest', name: 'igumen', payload: {} });
    await reply(store, 'userConfig', { users: LIST, datasources: DS });
    expect(store.getters['users/list'].map((u) => u.username)).toEqual(['boss', 'ivan', 'old', 'root']);
    expect(store.getters['users/datasources']).toEqual([DS[0]]);
    expect(store.getters['users/loaded']).toBe(true);
  });

  test('сброс без нового пароля — только username; успех — перезапрос списка', async () => {
    const { store, send } = setup();
    const p = store.dispatch('users/resetPassword', { username: 'ivan' });
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith({ type: 'post', request: 'resetUserPassword', name: 'igumen', payload: { username: 'ivan' } });
    await reply(store, 'resetUserPasswordSuccess', { user: { username: 'ivan' } });
    await expect(p).resolves.toEqual({ user: { username: 'ivan' } });
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'userConfigRequest' }));
  });

  test('ошибка правки отклоняет промис с кодом; ошибка списка — в state.error', async () => {
    const { store } = setup();
    const p = store.dispatch('users/resetPassword', { username: 'old' });
    await flushPromises();
    await fail(store, 'resetUserPasswordError', 'NO_DEFAULT_PASSWORD', 'нет пароля по умолчанию');
    await expect(p).rejects.toMatchObject({ code: 'NO_DEFAULT_PASSWORD' });
    await fail(store, 'userConfigError', 'FORBIDDEN', 'Недостаточно прав');
    expect(store.getters['users/error']).toBe('Недостаточно прав');
  });

  test('createUser: объект свой, временный пароль', async () => {
    const { store, send } = setup();
    const p = store.dispatch('users/createUser', { username: 'new', password: 'Temp-12345', permissionLevel: 2 });
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith({
      type: 'post', request: 'createUser', name: 'igumen',
      payload: { username: 'new', password: 'Temp-12345', permissionLevel: 2, dataSource: 'igumen', displayName: undefined, mustChangePassword: true },
    });
    await reply(store, 'createUserSuccess', { user: { username: 'new' } });
    await p;
  });

  test('уровень 4: все объекты; новый пользователь — в выбранный объект', async () => {
    const { store, send } = setup({ me: 'root', level: 4 });
    await reply(store, 'userConfig', { users: LIST, datasources: DS });
    expect(store.getters['users/list']).toHaveLength(5);
    const p = store.dispatch('users/createUser', { username: 'new', password: 'Temp-12345', permissionLevel: 1, dataSource: 'dacha' });
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'createUser', payload: expect.objectContaining({ dataSource: 'dacha' }) }));
    await reply(store, 'createUserSuccess', {});
    await p;
  });

  test('уровень 3: выбранный объект игнорируется — свой', async () => {
    const { store, send } = setup();
    store.dispatch('users/createUser', { username: 'new', password: 'Temp-12345', permissionLevel: 1, dataSource: 'dacha' }).catch(() => {});
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ payload: expect.objectContaining({ dataSource: 'igumen' }) }));
    store.commit('users/RESET');
  });

  test('нет ответа — TIMEOUT', async () => {
    jest.useFakeTimers();
    const { store } = setup();
    const p = store.dispatch('users/deleteUser', { username: 'ivan' });
    await Promise.resolve(); await Promise.resolve();
    jest.advanceTimersByTime(15001);
    await expect(p).rejects.toMatchObject({ code: 'TIMEOUT' });
    jest.useRealTimers();
  });
});

describe('UserList', () => {
  async function mountList(opts) {
    const ctx = setup(opts);
    const w = mount(UserList, { global: { plugins: [ctx.store], mocks: { $store: ctx.store } } });
    await reply(ctx.store, 'userConfig', { users: LIST, datasources: DS });
    await flushPromises();
    return { ...ctx, w };
  }
  afterEach(() => jest.restoreAllMocks());

  test('карточки своего объекта; у себя — без действий и выбора уровня', async () => {
    const { w } = await mountList();
    expect(w.find('[data-test="user-stranger"]').exists()).toBe(false); // сервер не прислал бы; store отфильтровал
    const me = w.find('[data-test="user-boss"]');
    expect(me.text()).toContain('это вы');
    expect(me.find('[data-test="reset"]').exists()).toBe(false);
    expect(me.find('[data-test="level"]').exists()).toBe(false);
    expect(w.find('[data-test="user-ivan"] [data-test="reset"]').exists()).toBe(true);
  });

  test('уровень 3: администратор системы — только просмотр, уровня 4 в списке нет', async () => {
    const { w } = await mountList();
    const root = w.find('[data-test="user-root"]');
    expect(root.find('[data-test="reset"]').exists()).toBe(false);
    expect(root.find('[data-test="super-note"]').exists()).toBe(true);
    expect(w.find('[data-test="user-ivan"] [data-test="level"]').findAll('option').map((o) => o.element.value)).toEqual(['1', '2', '3']);
    expect(w.find('[data-test="object"]').exists()).toBe(false);
    expect(w.find('[data-test="new-object"]').exists()).toBe(false);
  });

  test('уровень 4: все объекты, объект в карточке, выбор объекта и уровня 4', async () => {
    const { w, send } = await mountList({ me: 'root', level: 4 });
    expect(w.find('[data-test="user-stranger"] [data-test="object"]').text()).toBe('Дача (dacha)');
    expect(w.find('[data-test="user-boss"] [data-test="reset"]').exists()).toBe(true);
    expect(w.find('[data-test="user-ivan"] [data-test="level"]').findAll('option')).toHaveLength(4);
    const order = w.findAll('[data-test^="user-"]').map((c) => c.attributes('data-test'));
    expect(order[order.length - 1]).toBe('user-stranger'); // чужой объект — после своего
    expect(w.find('[data-test="new-object"]').element.value).toBe('igumen');
    await w.find('[data-test="new-username"]').setValue('petr');
    await w.find('[data-test="new-user-password"]').setValue('Temp-Pass-1');
    await w.find('[data-test="new-object"]').setValue('dacha');
    await w.find('[data-test="create"] form').trigger('submit');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'createUser', payload: expect.objectContaining({ username: 'petr', dataSource: 'dacha' }) }));
  });

  test('сброс пароля: подтверждение → запрос без пароля → сообщение', async () => {
    const { w, store, send } = await mountList();
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    await w.find('[data-test="user-ivan"] [data-test="reset"]').trigger('click');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'resetUserPassword', payload: { username: 'ivan' } }));
    await reply(store, 'resetUserPasswordSuccess', {});
    await flushPromises();
    expect(w.find('[data-test="user-ivan"] [data-test="note"]').text()).toContain('сброшен к паролю по умолчанию');
  });

  test('сброс отменён — запроса нет', async () => {
    const { w, send } = await mountList();
    jest.spyOn(window, 'confirm').mockReturnValue(false);
    await w.find('[data-test="user-ivan"] [data-test="reset"]').trigger('click');
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ request: 'resetUserPassword' }));
  });

  test('нет пароля по умолчанию — форма временного пароля', async () => {
    const { w, store, send } = await mountList();
    const card = () => w.find('[data-test="user-old"]');
    await card().find('[data-test="reset"]').trigger('click');
    expect(card().find('[data-test="reset-form"]').exists()).toBe(true);
    expect(card().find('[data-test="reset-submit"]').attributes('disabled')).toBeDefined();
    await card().find('[data-test="new-password"]').setValue('Temp-Pass-1');
    await card().find('[data-test="reset-form"]').trigger('submit');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'resetUserPassword', payload: { username: 'old', newPassword: 'Temp-Pass-1' } }));
    await reply(store, 'resetUserPasswordSuccess', {});
    await flushPromises();
    expect(card().find('[data-test="reset-form"]').exists()).toBe(false);
  });

  test('уровень и блокировка — userConfigEdit; ошибка сервера показывается', async () => {
    const { w, store, send } = await mountList();
    await w.find('[data-test="user-ivan"] [data-test="level"]').setValue('2');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'userConfigEdit', payload: { username: 'ivan', patch: { permissionLevel: 2 } } }));
    await fail(store, 'userConfigEditError', 'LAST_ADMIN');
    await flushPromises();
    expect(w.find('[data-test="user-ivan"] [data-test="note"]').text()).toBe('Нельзя оставить систему без администратора');
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    await w.find('[data-test="user-ivan"] [data-test="toggle-disabled"]').trigger('click');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'userConfigEdit', payload: { username: 'ivan', patch: { disabled: true } } }));
  });

  test('удаление — с подтверждением', async () => {
    const { w, send } = await mountList();
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    await w.find('[data-test="user-ivan"] [data-test="delete"]').trigger('click');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ request: 'deleteUser', payload: { username: 'ivan' } }));
  });

  test('новый пользователь: проверка полей, создание, форма очищается', async () => {
    const { w, store, send } = await mountList();
    const btn = () => w.find('[data-test="create-submit"]');
    await w.find('[data-test="new-username"]').setValue('пётр');
    await w.find('[data-test="new-user-password"]').setValue('short');
    expect(btn().attributes('disabled')).toBeDefined();
    await w.find('[data-test="new-user-password"]').setValue('Temp-Pass-1');
    await w.find('[data-test="new-level"]').setValue('2');
    expect(btn().attributes('disabled')).toBeUndefined();
    await w.find('[data-test="create"] form').trigger('submit');
    await flushPromises();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
      request: 'createUser',
      payload: expect.objectContaining({ username: 'пётр', password: 'Temp-Pass-1', permissionLevel: 2, mustChangePassword: true }),
    }));
    await reply(store, 'createUserSuccess', {});
    await flushPromises();
    expect(w.find('[data-test="create-note"]').text()).toContain('создан');
    expect(w.find('[data-test="new-username"]').element.value).toBe('');
  });
});
