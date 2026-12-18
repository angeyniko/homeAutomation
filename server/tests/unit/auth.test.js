
jest.mock('../../services/userStore', () => ({
  verifyCredentials: jest.fn(),
  recordLogin: jest.fn(() => Promise.resolve()),
  findUser: jest.fn(),
  resetPassword: jest.fn(),
  toPublic: jest.fn((u) => (u ? { username: u.username } : null)),
}));

const userStore = require('../../services/userStore');
const auth = require('../../services/auth');

const session = (extra = {}) => ({
  userId: 1, username: 'ivan', dID: 'd1', level: 1, tokenVersion: 0, mustChangePassword: false, ...extra,
});

describe('auth.checkMessageAccess: изоляция по dID', () => {
  beforeEach(() => {
    auth.setSession('c1', session());
    auth.setSession('admin', session({ username: 'boss', level: 3 }));
  });
  afterEach(() => {
    auth.clearSession('c1');
    auth.clearSession('admin');
  });

  test('пользователь работает со своим dID', () => {
    expect(auth.checkMessageAccess('c1', 'get', 'config', 'd1').ok).toBe(true);
  });

  test('чужой dID блокируется', () => {
    const res = auth.checkMessageAccess('c1', 'get', 'config', 'other');
    expect(res).toMatchObject({ ok: false, code: 'DID_MISMATCH' });
  });

  test('администратор объекта (уровень 3) — только свой объект', () => {
    expect(auth.checkMessageAccess('admin', 'post', 'createUser', 'd1').ok).toBe(true);
    expect(auth.checkMessageAccess('admin', 'post', 'createUser', 'other').code).toBe('DID_MISMATCH');
    expect(auth.checkMessageAccess('admin', 'get', 'config', 'other').code).toBe('DID_MISMATCH');
  });

  test('администратор системы (уровень 4) — любой объект; перенос пользователей — только ему', () => {
    auth.setSession('root', session({ username: 'root', level: 4 }));
    expect(auth.checkMessageAccess('root', 'get', 'config', 'other').ok).toBe(true);
    expect(auth.checkMessageAccess('root', 'post', 'linkUserToDataSource', 'd1').ok).toBe(true);
    expect(auth.checkMessageAccess('admin', 'post', 'linkUserToDataSource', 'd1').code).toBe('FORBIDDEN');
    auth.clearSession('root');
  });

  test('без name проверка dID не выполняется (совместимость)', () => {
    expect(auth.checkMessageAccess('c1', 'get', 'config').ok).toBe(true);
  });

  test('уровня 1 недостаточно для управления пользователями и расписаний', () => {
    expect(auth.checkMessageAccess('c1', 'post', 'deleteUser', 'd1').code).toBe('FORBIDDEN');
    expect(auth.checkMessageAccess('c1', 'post', 'resetUserPassword', 'd1').code).toBe('FORBIDDEN');
    expect(auth.checkMessageAccess('c1', 'get', 'schedules', 'd1').code).toBe('FORBIDDEN');
    expect(auth.checkMessageAccess('c1', 'get', 'messages', 'd1').ok).toBe(true);
  });

  test('видео: снимок доступен с уровня 1, статус только администратору', () => {
    expect(auth.checkMessageAccess('c1', 'get', 'videoSnapshot', 'd1').ok).toBe(true);
    expect(auth.checkMessageAccess('c1', 'get', 'videoStatus', 'd1').code).toBe('FORBIDDEN');
    expect(auth.checkMessageAccess('admin', 'get', 'videoStatus', 'd1').ok).toBe(true);
  });

  test('новые auth-запросы требуют сессию', () => {
    expect(auth.checkMessageAccess('c1', 'auth', 'telegramLinkCode').ok).toBe(true);
    expect(auth.checkMessageAccess('nobody', 'auth', 'telegramLinkCode').code).toBe('NO_SESSION');
    expect(auth.checkMessageAccess('nobody', 'auth', 'login').ok).toBe(true);
  });
});

describe('auth.invalidateUserSessions', () => {
  test('удаляет все сессии пользователя без учёта регистра', () => {
    auth.setSession('a', session({ username: 'Ivan' }));
    auth.setSession('b', session({ username: 'ivan' }));
    auth.setSession('c', session({ username: 'petr' }));
    expect(auth.invalidateUserSessions('IVAN')).toBe(2);
    expect(auth.getSession('a')).toBeNull();
    expect(auth.getSession('c')).not.toBeNull();
    auth.clearSession('c');
  });
});

describe('auth.resetOwnPassword', () => {
  afterEach(() => auth.clearSession('r1'));

  test('сбрасывает пароль своей учётной записи', async () => {
    auth.setSession('r1', session({ username: 'ivan' }));
    userStore.resetPassword.mockResolvedValue({ username: 'ivan', mustChangePassword: true });
    await expect(auth.resetOwnPassword('r1')).resolves.toMatchObject({ username: 'ivan' });
    expect(userStore.resetPassword).toHaveBeenCalledWith('ivan');
  });

  test('нет пароля по умолчанию — понятная ошибка; без сессии — NO_SESSION', async () => {
    auth.setSession('r1', session({ username: 'ivan' }));
    userStore.resetPassword.mockRejectedValue(Object.assign(new Error('x'), { code: 'NO_DEFAULT_PASSWORD' }));
    const res = await auth.resetOwnPassword('r1');
    expect(res.code).toBe('NO_DEFAULT_PASSWORD');
    expect(res.error).toContain('администратора');
    expect((await auth.resetOwnPassword('nobody')).code).toBe('NO_SESSION');
  });
});

describe('auth.loginUser', () => {
  const user = {
    id: 1, uid: 'u-1', username: 'ivan', dID: 'd1', permissionLevel: 2, tokenVersion: 0, disabled: false,
  };

  test('успешный вход создаёт сессию и возвращает профиль', async () => {
    userStore.verifyCredentials.mockResolvedValue(user);
    const res = await auth.loginUser('cl-ok', 'ivan', 'pass', '1.1.1.1');
    expect(res.token).toBeDefined();
    expect(res.profile).toEqual({ username: 'ivan' });
    expect(auth.getSession('cl-ok')).toMatchObject({ uid: 'u-1', level: 2 });
    expect(userStore.recordLogin).toHaveBeenCalledWith('ivan');
    auth.clearSession('cl-ok');
  });

  test('отключённая учётная запись не входит, сессия не создаётся', async () => {
    userStore.verifyCredentials.mockResolvedValue({ ...user, disabled: true });
    const res = await auth.loginUser('cl-off', 'ivan', 'pass', '2.2.2.2');
    expect(res.code).toBe('ACCOUNT_DISABLED');
    expect(auth.getSession('cl-off')).toBeNull();
  });

  test('неверный пароль', async () => {
    userStore.verifyCredentials.mockResolvedValue(null);
    const res = await auth.loginUser('cl-bad', 'ivan', 'nope', '3.3.3.3');
    expect(res.code).toBe('BAD_CREDENTIALS');
  });

  test('очередь проверок паролей переполнена → BUSY, сессии нет', async () => {
    userStore.verifyCredentials.mockRejectedValue(Object.assign(new Error('busy'), { code: 'PASSWORD_BUSY' }));
    const res = await auth.loginUser('cl-busy', 'ivan', 'pass', '4.4.4.4');
    expect(res.code).toBe('BUSY');
    expect(auth.getSession('cl-busy')).toBeNull();
  });

  test('resume отключённого пользователя отклоняется', async () => {
    userStore.findUser.mockResolvedValue({ ...user, disabled: true });
    const token = auth.issueToken(user);
    const res = await auth.resumeSession('cl-res', token);
    expect(res.code).toBe('ACCOUNT_DISABLED');
  });
});

describe('auth: время жизни сессии и таймаут входа', () => {
  const cfg = require('../../services/authConfig');
  const T = cfg.AUTH_TIMEOUT_MS;

  afterEach(() => {
    ['s1', 's2', 's3', 's4', 's5'].forEach((id) => auth.forgetConnection(id));
  });

  test('сессия не истекает по бездействию', () => {
    auth.trackConnection('s1');
    auth.setSession('s1', session());
    auth.getSession('s1').lastActivity = Date.now() - 10 * T;

    expect(auth.cleanupSessions(Date.now() + 10 * T)).toEqual([]);
    expect(auth.checkMessageAccess('s1', 'get', 'config', 'd1').ok).toBe(true);
  });

  test('соединение без входа возвращается после AUTH_TIMEOUT_MS ровно один раз', () => {
    auth.trackConnection('s2');
    const now = Date.now();
    expect(auth.cleanupSessions(now + T - 1)).toEqual([]);
    expect(auth.cleanupSessions(now + T + 10)).toEqual(['s2']);
    expect(auth.cleanupSessions(now + 2 * T + 10)).toEqual([]);
  });

  test('вход снимает отсчёт', () => {
    auth.trackConnection('s3');
    auth.setSession('s3', session());
    expect(auth.cleanupSessions(Date.now() + T + 10)).toEqual([]);
  });

  test('logout и отзыв сессий снова запускают отсчёт', () => {
    auth.trackConnection('s4');
    auth.setSession('s4', session({ username: 'petr' }));
    auth.trackConnection('s5');
    auth.setSession('s5', session({ username: 'olga' }));

    auth.logout('s4');
    expect(auth.invalidateUserSessions('olga')).toBe(1);

    expect(auth.cleanupSessions(Date.now() + T + 10).sort()).toEqual(['s4', 's5']);
  });

  test('закрытое соединение забывается полностью', () => {
    auth.trackConnection('s2');
    auth.setSession('s2', session());
    auth.forgetConnection('s2');

    expect(auth.getSession('s2')).toBeNull();
    auth.clearSession('s2');
    expect(auth.cleanupSessions(Date.now() + T + 10)).toEqual([]);
  });
});

describe('auth.checkMessageAccess: недопустимый dID', () => {
  afterEach(() => auth.forgetConnection('adm'));

  test('отклоняется даже для администратора системы', () => {
    auth.setSession('adm', session({ username: 'boss', level: 4 }));
    expect(auth.checkMessageAccess('adm', 'get', 'config', '../../etc/x'))
      .toMatchObject({ ok: false, code: 'DID_MISMATCH' });
    expect(auth.checkMessageAccess('adm', 'get', 'config', 'other_did').ok).toBe(true);
  });
});
