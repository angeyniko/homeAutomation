// auth.js
'use strict';

const jwt = require('jsonwebtoken');
const cfg = require('./authConfig');
const userStore = require('./userStore');
const logger = require('./logger.js');
logger.initLogging();

// ── Сессии, привязанные к clientId WS-соединения ────────────────────────
// Сессия живёт, пока открыто соединение: по бездействию она не истекает и
// заканчивается только при logout, отзыве (смена пароля, уровня, dID, блокировка)
// или закрытии соединения. lastActivity хранится для диагностики.
const sessions = new Map();
// clientId -> { userId, username, dID, level, tokenVersion, mustChangePassword, lastActivity }

// Открытые соединения без сессии: clientId -> с какого момента нет сессии.
// Если за AUTH_TIMEOUT_MS вход не выполнен, cleanupSessions() возвращает
// такое соединение, и serverapp его закрывает.
const tracked = new Set();
const unauthSince = new Map();

// ── Rate-limit ──────────────────────────────────────────────────────────
const loginAttempts = new Map(); // "u:<username>" -> { count, until }
const ipAttempts    = new Map(); // "i:<ip>"       -> { count, until }

// ── JWT ─────────────────────────────────────────────────────────────────
function issueToken(user) {
  return jwt.sign(
    { sub: user.id, username: user.username, dID: user.dID, tv: user.tokenVersion || 0 },
    cfg.JWT_SECRET,
    { expiresIn: cfg.JWT_EXPIRES, issuer: cfg.JWT_ISSUER }
  );
}

function verifyToken(token) {
  if (!token) throw new Error('No token provided');
  return jwt.verify(token, cfg.JWT_SECRET, { issuer: cfg.JWT_ISSUER });
}

// ── Сессии ──────────────────────────────────────────────────────────────
const getSession   = (clientId) => sessions.get(clientId) || null;
const touchSession = (clientId) => { const s = sessions.get(clientId); if (s) s.lastActivity = Date.now(); };

function setSession(clientId, s) {
  sessions.set(clientId, { ...s, lastActivity: Date.now() });
  unauthSince.delete(clientId);
}

// Соединение остаётся открытым, но без сессии: снова запускаем отсчёт времени на вход
function markUnauthenticated(clientId) {
  if (tracked.has(clientId)) unauthSince.set(clientId, Date.now());
}

function clearSession(clientId) {
  const had = sessions.delete(clientId);
  markUnauthenticated(clientId);
  return had;
}

// Новое WS-соединение Dashboard: до входа у него нет сессии
function trackConnection(clientId) {
  tracked.add(clientId);
  if (!sessions.has(clientId)) unauthSince.set(clientId, Date.now());
}

// Соединение закрыто: забываем и сессию, и отсчёт
function forgetConnection(clientId) {
  tracked.delete(clientId);
  unauthSince.delete(clientId);
  sessions.delete(clientId);
}

// Периодическая очистка (один таймер на процесс, см. serverapp):
//   1) снимает истёкшие записи rate-limit, иначе карты растут бесконечно;
//   2) возвращает clientId соединений, которые дольше AUTH_TIMEOUT_MS остаются
//      без сессии (0 — проверка выключена). Их закрывает вызывающая сторона.
function cleanupSessions(now = Date.now()) {
  for (const [k, v] of loginAttempts) {
    if (v.until && v.until < now) loginAttempts.delete(k);
  }
  for (const [k, v] of ipAttempts) {
    if (v.until && v.until < now) ipAttempts.delete(k);
  }

  const expired = [];
  if (cfg.AUTH_TIMEOUT_MS) {
    for (const [id, since] of unauthSince) {
      if (now - since > cfg.AUTH_TIMEOUT_MS) {
        unauthSince.delete(id);
        expired.push(id);
      }
    }
  }
  if (expired.length) {
    logger.logInfoMessage(`[auth] - cleanupSessions: соединений без входа дольше AUTH_TIMEOUT_MS: ${expired.length}`);
  }
  return expired;
}

// ── Rate-limit helpers ──────────────────────────────────────────────────
function checkLoginLock(username, ip) {
  const now = Date.now();
  const u = loginAttempts.get(`u:${username}`);
  const i = ipAttempts.get(`i:${ip}`);
  if (u && u.count >= cfg.LOGIN_MAX_ATTEMPTS && u.until > now) {
    return { locked: true, retryAfter: Math.ceil((u.until - now) / 1000) };
  }
  if (i && i.count >= cfg.LOGIN_IP_MAX_ATTEMPTS && i.until > now) {
    return { locked: true, retryAfter: Math.ceil((i.until - now) / 1000) };
  }
  return { locked: false };
}

function bumpCounter(map, key, max, now) {
  const cur = map.get(key) || { count: 0, until: 0 };
  if (cur.until < now) { cur.count = 0; cur.until = 0; }
  cur.count++;
  if (cur.count >= max) cur.until = now + cfg.LOGIN_LOCK_MS;
  map.set(key, cur);
}

function recordLoginFailure(username, ip) {
  const now = Date.now();
  bumpCounter(loginAttempts, `u:${username}`, cfg.LOGIN_MAX_ATTEMPTS, now);
  bumpCounter(ipAttempts,    `i:${ip}`,       cfg.LOGIN_IP_MAX_ATTEMPTS, now);
}

function clearLoginFailures(username, ip) {
  loginAttempts.delete(`u:${username}`);
  ipAttempts.delete(`i:${ip}`);
}

// ── Логин ───────────────────────────────────────────────────────────────
async function loginUser(clientId, username, password, ip = 'unknown') {
  const uname = String(username || '').trim();
  if (!uname || !password) return { error: 'Не указан логин или пароль', code: 'MISSING_FIELDS' };

  const lock = checkLoginLock(uname, ip);
  if (lock.locked) {
    return { error: `Слишком много попыток. Повторите через ${lock.retryAfter} сек.`, code: 'LOCKED' };
  }

  let user;
  try {
    user = await userStore.verifyCredentials(uname, password);
  } catch (e) {
    // очередь проверок паролей переполнена (перебор) — не ошибка сервера
    if (e.code === 'PASSWORD_BUSY') return { error: 'Сервер занят, повторите вход через несколько секунд', code: 'BUSY' };
    throw e;
  }
  if (!user) {
    recordLoginFailure(uname, ip);
    return { error: 'Неверный логин или пароль', code: 'BAD_CREDENTIALS' };
  }

  if (user.disabled) return { error: 'Учётная запись отключена', code: 'ACCOUNT_DISABLED' };

  clearLoginFailures(uname, ip);
  const token = issueToken(user);
  userStore.recordLogin(user.username).catch((e) => logger.logErrorMessage(`[auth] - recordLogin: ${e.message}`));
  setSession(clientId, {
    userId: user.id,
    uid: user.uid,
    username: user.username,
    dID: user.dID,
    level: user.permissionLevel,
    tokenVersion: user.tokenVersion || 0,
    mustChangePassword: !!user.mustChangePassword,
  });

  logger.logInfoMessage(`[auth] - loginUser: ${uname} (${user.dID}, level=${user.permissionLevel})`);
  return {
    token,
    username: user.username,
    userlevel: user.permissionLevel,
    dID: user.dID,
    mustChangePassword: !!user.mustChangePassword,
    profile: userStore.toPublic(user),
  };
}

// ── Resume ──────────────────────────────────────────────────────────────
async function resumeSession(clientId, token) {
  try {
    const payload = verifyToken(token);
    const user = await userStore.findUser(payload.username);
    if (!user) return { error: 'Пользователь не найден', code: 'NO_USER' };
    if (user.disabled) return { error: 'Учётная запись отключена', code: 'ACCOUNT_DISABLED' };
    if ((user.tokenVersion || 0) !== (payload.tv || 0)) {
      return { error: 'Токен отозван', code: 'TOKEN_REVOKED' };
    }
    setSession(clientId, {
      userId: user.id,
      uid: user.uid,
      username: user.username,
      dID: user.dID,
      level: user.permissionLevel,
      tokenVersion: user.tokenVersion || 0,
      mustChangePassword: !!user.mustChangePassword,
    });
    return {
      token,
      username: user.username,
      userlevel: user.permissionLevel,
      dID: user.dID,
      mustChangePassword: !!user.mustChangePassword,
      profile: userStore.toPublic(user),
    };
  } catch (e) {
    return { error: 'Недействительный токен', code: 'BAD_TOKEN' };
  }
}

// ── Logout ──────────────────────────────────────────────────────────────
function logout(clientId) {
  const s = sessions.get(clientId);
  if (s) logger.logInfoMessage(`[auth] - logout: ${s.username}`);
  clearSession(clientId);
}

// ── Change own password ─────────────────────────────────────────────────
async function changeOwnPassword(clientId, oldPassword, newPassword) {
  const s = getSession(clientId);
  if (!s) return { error: 'Нет активной сессии', code: 'NO_SESSION' };
  try {
    const updated = await userStore.changePassword(s.username, oldPassword, newPassword);
    const token = issueToken(updated);
    s.tokenVersion = updated.tokenVersion || 0;
    s.mustChangePassword = false;
    return { token, message: 'Пароль изменён' };
  } catch (e) {
    return { error: e.message, code: e.code || 'CHANGE_ERROR' };
  }
}

// Сброс своего пароля (кнопка в профиле): пароль, заданный пользователем, удаляется — остаётся пароль
// по умолчанию (заданный администратором); при входе — обязательная смена. Сессии пользователя
// (включая текущую) завершает вызывающий после ответа клиенту.
async function resetOwnPassword(clientId) {
  const s = getSession(clientId);
  if (!s) return { error: 'Нет активной сессии', code: 'NO_SESSION' };
  try {
    await userStore.resetPassword(s.username);
    logger.logInfoMessage(`[auth] - resetOwnPassword: ${s.username}`);
    return { username: s.username, message: 'Пароль сброшен к паролю по умолчанию' };
  } catch (e) {
    const message = e.code === 'NO_DEFAULT_PASSWORD'
      ? 'Пароля по умолчанию нет — попросите администратора задать временный пароль'
      : e.message;
    return { error: message, code: e.code || 'RESET_ERROR' };
  }
}

// ── Refresh ─────────────────────────────────────────────────────────────
async function refresh(clientId) {
  const s = getSession(clientId);
  if (!s) return { error: 'Нет активной сессии', code: 'NO_SESSION' };
  const user = await userStore.findUser(s.username);
  if (!user) return { error: 'Пользователь не найден', code: 'NO_USER' };
  if (user.disabled || (user.tokenVersion || 0) !== s.tokenVersion) {
    clearSession(clientId);
    return { error: 'Токен отозван', code: 'TOKEN_REVOKED' };
  }
  touchSession(clientId);
  return { token: issueToken(user) };
}

// ── Профиль и сброс сессий ──────────────────────────────────────────────
async function getProfile(clientId) {
  const s = getSession(clientId);
  if (!s) return null;
  return userStore.toPublic(await userStore.findUser(s.username));
}

function invalidateUserSessions(username) {
  const n = String(username || '').trim().toLowerCase();
  let count = 0;
  for (const [id, s] of sessions) {
    if (String(s.username).toLowerCase() === n) {
      clearSession(id);
      count++;
    }
  }
  if (count) logger.logInfoMessage(`[auth] - invalidateUserSessions: ${username}, сессий ${count}`);
  return count;
}

// ── Права ───────────────────────────────────────────────────────────────
function requiredLevel(type, request) {
  const table = cfg.REQUIRED_LEVEL[type];
  if (!table) return null;
  return table[request] ?? table._default ?? null;
}

function hasLevel(clientId, type, request) {
  const s = getSession(clientId);
  if (!s) return false;
  const need = requiredLevel(type, request);
  if (need === null) return false;
  return s.level >= need;
}

// ── Главный middleware ──────────────────────────────────────────────────
function checkMessageAccess(clientId, type, request, name) {
  // 1. Публичные auth-запросы
  if (type === 'auth' && cfg.PUBLIC_AUTH_REQUESTS.has(request)) return { ok: true };

  // 2. Остальные auth — нужна сессия
  if (type === 'auth') {
    const s = getSession(clientId);
    if (!s) return { ok: false, code: 'NO_SESSION', message: 'Не авторизован' };
    touchSession(clientId);
    return { ok: true };
  }

  // 3. Остальное — сессия + уровень
  const s = getSession(clientId);
  if (!s) return { ok: false, code: 'NO_SESSION', message: 'Не авторизован' };
  // name используется как dID в именах файлов: недопустимый не пропускаем никому, включая уровень 4
  if (name !== undefined && !cfg.isValidDID(name)) {
    logger.logErrorMessage(`[auth] - недопустимый dID от ${s.username}`);
    return { ok: false, code: 'DID_MISMATCH', message: 'Нет доступа к чужому источнику данных' };
  }
  // Чужой объект — только администратору системы (уровень 4); уровень 3 — администратор своего объекта
  if (name !== undefined && s.level < cfg.SUPER_LEVEL && name !== s.dID) {
    logger.logErrorMessage(`[auth] - DID_MISMATCH: ${s.username} (${s.dID}) -> ${name}`);
    return { ok: false, code: 'DID_MISMATCH', message: 'Нет доступа к чужому источнику данных' };
  }
  if (!hasLevel(clientId, type, request)) {
    logger.logErrorMessage(`[auth] - FORBIDDEN: ${s.username} (level=${s.level}) -> ${type}/${request}`);
    return { ok: false, code: 'FORBIDDEN', message: 'Недостаточно прав' };
  }
  touchSession(clientId);
  return { ok: true };
}

module.exports = {
  issueToken, verifyToken,
  loginUser, resumeSession, logout, refresh, changeOwnPassword, resetOwnPassword,
  getSession, setSession, clearSession, touchSession, cleanupSessions,
  trackConnection, forgetConnection,
  hasLevel, requiredLevel, checkMessageAccess,
  getProfile, invalidateUserSessions,
};