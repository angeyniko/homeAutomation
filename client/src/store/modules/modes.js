// store/modules/modes.js
// Режимы работы объекта (docs/modes.md): Все дома, Охрана, Эко, Норма.
//   active    — включённые режимы ['home', …] (response 'modes'; сервер присылает их на get/modes
//               и всем вкладкам dID после каждого изменения — из приложения или Telegram)
//   changedAt, changedBy, source — последнее изменение; history — 10 последних
//   loaded    — данные получены
//
// toggle() возвращает промис: resolve — response/modesSuccess { changed, active, delivered },
// reject — error/modesError (Error с code) или TIMEOUT. Изменения отправляются по одному.
// Взаимоисключение (включение режима выключает его пару) выполняет сервер.
import logger from './logger';

const SAVE_TIMEOUT_MS = 15000;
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

const initialState = () => ({
  active: [],
  changedAt: null,
  changedBy: null,
  source: null,
  history: [],
  loaded: false,
});

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET(state, data) {
      const d = data && typeof data === 'object' ? data : {};
      state.active = Array.isArray(d.active) ? d.active : [];
      state.changedAt = d.changedAt || null;
      state.changedBy = d.changedBy || null;
      state.source = d.source || null;
      state.history = Array.isArray(d.history) ? d.history : [];
      state.loaded = true;
    },
    RESET(state) {
      Object.assign(state, initialState());
      settle('reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
    },
  },

  actions: {
    // Ответы сервера модуля режимов; true — обработан здесь
    handleResponse({ commit }, response) {
      const request = response?.request;
      if (request === 'modes') {
        commit('SET', response.payload);
        return true;
      }
      if (request === 'modesSuccess') {
        settle('resolve', response.payload || {});
        return true;
      }
      return false;
    },

    // error/modesError — отклоняет ожидающее изменение; без ожидания — сообщение
    handleError({ dispatch, rootGetters }, payload = {}) {
      const err = Object.assign(new Error(payload.message || 'Режим не изменён'), { code: payload.code || 'MODE_ERROR' });
      if (!settle('reject', err)) {
        dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
      }
      if (rootGetters.dID) dispatch('request').catch((e) => logger.warn('[modes] перезапрос:', e.message));
    },

    async request({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID) return;
      await dispatch('websocket/send', { type: 'get', request: 'modes', name: dID, payload: {} }, { root: true });
    },

    // Включить / выключить режим
    toggle({ dispatch, rootGetters }, { mode, on }) {
      const run = async () => {
        const dID = rootGetters.dID;
        if (!dID) throw Object.assign(new Error('Нет сессии'), { code: 'NO_SESSION' });
        const result = new Promise((resolve, reject) => {
          const timer = setTimeout(() => settle('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), SAVE_TIMEOUT_MS);
          waiter = { resolve, reject, timer };
        });
        try {
          await dispatch('websocket/send', { type: 'post', request: 'modes', name: dID, payload: { mode, on } }, { root: true });
        } catch (e) {
          settle('reject', e);
        }
        const r = await result;
        logger.info(`[modes] - ${mode} ${on ? 'вкл' : 'выкл'}: ${(r.active || []).join(', ') || '—'}, Node-RED ${r.delivered ?? '—'}`);
        return r;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
  },

  getters: {
    loaded: (state) => state.loaded,
    active: (state) => state.active,
    isActive: (state) => (id) => state.active.includes(id),
    lastChange: (state) => ({ at: state.changedAt, by: state.changedBy, source: state.source }),
    history: (state) => state.history,
  },
};
