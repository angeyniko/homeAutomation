// store/modules/users.js
// Пользователи (страница /users). Сервер отдаёт список по post/userConfigRequest
// (response/userConfig: { users, datasources }) и сам ограничивает его: администратору объекта
// (уровень 3) — свой объект (dID), администратору системы (уровень 4) — все объекты.
// На всякий случай ниже уровня 4 список ещё раз фильтруется по своему dID.
//
// Правки — промисы (по одной за раз): resolve — ответ *Success, reject — error/*Error (Error с code:
// SELF_EDIT, SELF_DELETE, LAST_ADMIN, NO_DEFAULT_PASSWORD, USER_EXISTS, WEAK_PASSWORD, TIMEOUT…).
// После каждой удачной правки список перезапрашивается.
//   createUser({ username, password, permissionLevel, displayName, dataSource? }) — временный пароль
//              (mustChangePassword); dataSource (объект) выбирает только уровень 4, иначе — свой dID
//   updateUser({ username, patch })                                   — patch: permissionLevel | disabled
//   resetPassword({ username, newPassword? })                         — без newPassword: к паролю по умолчанию
//   deleteUser({ username })
import logger from './logger';

const EDIT_TIMEOUT_MS = 15000;

// Ответы сервера на правки и их ошибки
const SUCCESS = ['createUserSuccess', 'userConfigEditSuccess', 'resetUserPasswordSuccess', 'deleteUserSuccess'];
export const USER_ERRORS = ['userConfigError', 'createUserError', 'userConfigEditError', 'resetUserPasswordError', 'deleteUserError'];

let waiter = null;
let chain = Promise.resolve();

function settle(fn, arg) {
  if (!waiter) return false;
  const w = waiter;
  waiter = null;
  clearTimeout(w.timer);
  fn === 'resolve' ? w.resolve(arg) : w.reject(arg);
  return true;
}

const SUPER_LEVEL = 4;

const initialState = () => ({
  list: [],
  datasources: [],
  loaded: false,
  error: null,
});

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET(state, { users, datasources } = {}) {
      state.list = Array.isArray(users) ? users : [];
      state.datasources = Array.isArray(datasources) ? datasources : [];
      state.loaded = true;
      state.error = null;
    },
    SET_ERROR(state, error) {
      state.error = error || null;
      state.loaded = true;
    },
    RESET(state) {
      Object.assign(state, initialState());
      settle('reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
    },
  },

  actions: {
    async request({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID) return;
      await dispatch('websocket/send', { type: 'post', request: 'userConfigRequest', name: dID, payload: {} }, { root: true });
    },

    handleResponse({ commit, dispatch, rootGetters }, response) {
      const request = response?.request;
      if (request === 'userConfig') {
        const dID = rootGetters.dID;
        const all = (rootGetters.level || 0) >= SUPER_LEVEL;
        const users = (response.payload?.users || []).filter((u) => u && (all || u.dID === dID));
        const datasources = (response.payload?.datasources || []).filter((d) => d && (all || d.did === dID));
        commit('SET', { users, datasources });
        return true;
      }
      if (SUCCESS.includes(request)) {
        settle('resolve', response.payload || {});
        dispatch('request').catch((e) => logger.warn('[users] перезапрос:', e.message));
        return true;
      }
      return false;
    },

    // error/*Error по пользователям: отклоняет ожидающую правку; ошибка списка — в state.error
    handleError({ commit, dispatch }, { request, payload = {} } = {}) {
      const err = Object.assign(new Error(payload.message || 'Действие не выполнено'), {
        code: payload.code || 'USER_ERROR',
      });
      if (request === 'userConfigError') {
        commit('SET_ERROR', err.message);
        return;
      }
      if (!settle('reject', err)) {
        dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
      }
    },

    // Отправка правки и ожидание ответа; правки идут по одной
    send({ dispatch, rootGetters }, { request, payload }) {
      const run = () => new Promise((resolve, reject) => {
        const dID = rootGetters.dID;
        if (!dID) {
          reject(Object.assign(new Error('Нет объекта (dID)'), { code: 'NO_DID' }));
          return;
        }
        const timer = setTimeout(() => {
          settle('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' }));
        }, EDIT_TIMEOUT_MS);
        waiter = { resolve, reject, timer };
        dispatch('websocket/send', { type: 'post', request, name: dID, payload }, { root: true })
          .catch((e) => settle('reject', Object.assign(new Error(e.message), { code: e.code || 'NO_CONNECTION' })));
      });
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },

    createUser({ dispatch, rootGetters }, { username, password, permissionLevel, displayName, dataSource }) {
      const target = (rootGetters.level || 0) >= SUPER_LEVEL && dataSource ? dataSource : rootGetters.dID;
      return dispatch('send', {
        request: 'createUser',
        payload: {
          username, password, permissionLevel, dataSource: target,
          displayName: displayName || undefined, mustChangePassword: true,
        },
      });
    },

    updateUser({ dispatch }, { username, patch }) {
      return dispatch('send', { request: 'userConfigEdit', payload: { username, patch } });
    },

    resetPassword({ dispatch }, { username, newPassword }) {
      const payload = newPassword ? { username, newPassword } : { username };
      return dispatch('send', { request: 'resetUserPassword', payload });
    },

    deleteUser({ dispatch }, { username }) {
      return dispatch('send', { request: 'deleteUser', payload: { username } });
    },
  },

  getters: {
    list: (state) => state.list,
    datasources: (state) => state.datasources,
    loaded: (state) => state.loaded,
    error: (state) => state.error,
  },
};
