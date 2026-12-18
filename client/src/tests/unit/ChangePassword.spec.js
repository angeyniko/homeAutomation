// src/tests/unit/ChangePassword.spec.js
// Смена пароля: правила на лету, отправка, ошибки сервера, куда переходить после смены.

jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { mount, flushPromises } from '@vue/test-utils';
import ChangePassword from '@/components/ChangePassword.vue';

function setup({ forced = false, fail = null, minLength = 8 } = {}) {
  const dispatch = jest.fn(async (action) => {
    if (action === 'auth/changePassword' && fail) throw Object.assign(new Error(fail.message || 'x'), { code: fail.code });
    return true;
  });
  const $store = {
    state: { auth: { user: { username: 'ivan' } } },
    getters: {
      'auth/mustChangePassword': forced,
      'service/passwordMinLength': minLength,
      'appearance/bgThemeClass': 'bg-theme--default',
      'appearance/customColor': '#000',
    },
    dispatch,
  };
  const $router = { push: jest.fn() };
  const w = mount(ChangePassword, { global: { mocks: { $store, $router } } });
  const fill = async (o, n, r = n) => {
    await w.find('[data-test="old"]').setValue(o);
    await w.find('[data-test="new"]').setValue(n);
    await w.find('[data-test="repeat"]').setValue(r);
  };
  return { w, dispatch, $router, fill };
}

describe('ChangePassword', () => {
  afterEach(() => localStorage.clear());

  test('правила: длина с сервера, отличие от текущего, повтор; кнопка — только когда всё выполнено', async () => {
    const { w, fill } = setup({ minLength: 10 });
    const btn = () => w.find('[data-test="submit"]').attributes('disabled');
    expect(w.find('[data-test="rules"]').text()).toContain('не короче 10 символов');
    await fill('old-pass-1', 'short');
    expect(btn()).toBeDefined();
    await fill('old-pass-1', 'old-pass-1');
    expect(btn()).toBeDefined(); // совпадает с текущим
    await fill('old-pass-1', 'new-pass-123', 'new-pass-12');
    expect(btn()).toBeDefined(); // повтор не совпадает
    await fill('old-pass-1', 'new-pass-123');
    expect(btn()).toBeUndefined();
    expect(w.findAll('.password-rule--ok')).toHaveLength(3);
  });

  test('временный пароль: можно оставить тот же — правило «отличается» не требуется', async () => {
    const { w, fill, dispatch, $router } = setup({ forced: true });
    expect(w.find('[data-test="rules"]').text()).not.toContain('отличается');
    await fill('temp-pass-1', 'temp-pass-1');
    expect(w.find('[data-test="submit"]').attributes('disabled')).toBeUndefined();
    await w.find('form').trigger('submit');
    await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('auth/changePassword', { oldPassword: 'temp-pass-1', newPassword: 'temp-pass-1' });
    expect(dispatch).toHaveBeenCalledWith('popup/show', expect.objectContaining({ message: expect.stringContaining('оставлен прежним') }));
    expect($router.push).toHaveBeenCalledWith('/');
  });

  test('«Оставить текущий пароль»: только текущий, без новых полей', async () => {
    const { w, dispatch } = setup({ forced: true });
    const keep = () => w.find('[data-test="keep"]');
    expect(keep().attributes('disabled')).toBeDefined();
    await w.find('[data-test="old"]').setValue('temp-pass-1');
    expect(keep().attributes('disabled')).toBeUndefined();
    await keep().trigger('click');
    await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('auth/changePassword', { oldPassword: 'temp-pass-1', newPassword: 'temp-pass-1' });
  });

  test('смена по желанию: кнопки «Оставить» нет', () => {
    const { w } = setup();
    expect(w.find('[data-test="keep"]').exists()).toBe(false);
  });

  test('показать пароли — поля становятся текстовыми', async () => {
    const { w } = setup();
    expect(w.find('[data-test="new"]').attributes('type')).toBe('password');
    await w.find('[data-test="show"]').setValue(true);
    expect(w.find('[data-test="new"]').attributes('type')).toBe('text');
  });

  test('по желанию: «назад» есть, после смены — в профиль', async () => {
    const { w, fill, dispatch, $router } = setup();
    expect(w.find('[data-test="back"]').exists()).toBe(true);
    expect(w.find('[data-test="logout"]').exists()).toBe(false);
    await fill('old-pass-1', 'new-pass-123');
    await w.find('form').trigger('submit');
    await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('auth/changePassword', { oldPassword: 'old-pass-1', newPassword: 'new-pass-123' });
    expect(dispatch).toHaveBeenCalledWith('popup/show', expect.objectContaining({ type: 'success' }));
    expect($router.push).toHaveBeenCalledWith('/profile');
  });

  test('временный пароль: без «назад», есть «Выйти»; после смены — на сохранённый адрес', async () => {
    localStorage.setItem('redirectPath', '/devices');
    const { w, fill, $router } = setup({ forced: true });
    expect(w.find('[data-test="back"]').exists()).toBe(false);
    expect(w.find('[data-test="forced-note"]').text()).toContain('«ivan»');
    expect(w.find('[data-test="logout"]').exists()).toBe(true);
    await fill('temp-pass', 'new-pass-123');
    await w.find('form').trigger('submit');
    await flushPromises();
    expect($router.push).toHaveBeenCalledWith('/devices');
    expect(localStorage.getItem('redirectPath')).toBeNull();
  });

  test.each([
    ['/change-password', '/'],
    ['//evil.com', '/'],
    [null, '/'],
  ])('временный пароль: redirectPath %s → %s', async (saved, expected) => {
    if (saved) localStorage.setItem('redirectPath', saved);
    const { w, fill, $router } = setup({ forced: true });
    await fill('temp-pass', 'new-pass-123');
    await w.find('form').trigger('submit');
    await flushPromises();
    expect($router.push).toHaveBeenCalledWith(expected);
  });

  test.each([
    ['BAD_PASSWORD', 'Текущий пароль неверен'],
    ['WEAK_PASSWORD', 'Пароль должен быть не короче 12 символов'],
    ['NO_CONNECTION', 'Нет соединения с сервером'],
    ['TOKEN_REVOKED', 'Сессия завершена — войдите заново'],
  ])('ошибка %s — понятный текст, переход не выполняется', async (code, text) => {
    const { w, fill, $router } = setup({ fail: { code, message: 'Пароль должен быть не короче 12 символов' } });
    await fill('old-pass-1', 'new-pass-123');
    await w.find('form').trigger('submit');
    await flushPromises();
    expect(w.find('[data-test="error"]').text()).toBe(text);
    expect($router.push).not.toHaveBeenCalled();
    expect(w.find('[data-test="submit"]').attributes('disabled')).toBeUndefined();
  });

  test('выйти (временный пароль)', async () => {
    const { w, dispatch, $router } = setup({ forced: true });
    await w.find('[data-test="logout"]').trigger('click');
    await flushPromises();
    expect(dispatch).toHaveBeenCalledWith('auth/logout');
    expect($router.push).toHaveBeenCalledWith('/login');
  });
});
