// store/modules/cameraAlerts.js
// Что делать при движении в кадре — настройки камер объекта (docs/camera-alerts.md на сервере).
//   items  — { cameraId: { notify, photo, video, channel, modes, intervals, periods, updatedAt, updatedBy } }
//            (response 'cameraAlerts': на get/cameraAlerts и всем вкладкам объекта после каждой правки)
//   editor — открытый экран настроек: { open, cameraId }
//
// save() возвращает промис: resolve — response/cameraAlertsSuccess, reject — error/cameraAlertsError
// (Error с code) или TIMEOUT. Правки отправляются по одной.
import logger from './logger';

const SAVE_TIMEOUT_MS = 15000;
let waiter = null;
let chain = Promise.resolve();

// Камера без записи на сервере ведёт себя так (как раньше — только видео в Telegram)
export const DEFAULT_SETTINGS = Object.freeze({
  notify: false, photo: false, video: true, channel: 'telegram', message: '', modes: [], intervals: [], periods: [],
});

function settle(fn, arg) {
  if (!waiter) return false;
  const w = waiter;
  waiter = null;
  clearTimeout(w.timer);
  fn === 'resolve' ? w.resolve(arg) : w.reject(arg);
  return true;
}

const initialState = () => ({
  items: {},
  loaded: false,
  editor: { open: false, cameraId: null },
});

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET(state, payload) {
      const items = payload && typeof payload.items === 'object' && payload.items ? payload.items : {};
      state.items = items;
      state.loaded = true;
    },
    OPEN(state, cameraId) {
      state.editor = { open: true, cameraId };
    },
    CLOSE(state) {
      state.editor = { open: false, cameraId: null };
    },
    RESET(state) {
      Object.assign(state, initialState());
      settle('reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
    },
  },

  actions: {
    // Ответы сервера; true — обработан здесь
    handleResponse({ commit }, response) {
      const request = response?.request;
      if (request === 'cameraAlerts') {
        commit('SET', response.payload);
        return true;
      }
      if (request === 'cameraAlertsSuccess') {
        settle('resolve', response.payload || {});
        return true;
      }
      return false;
    },

    // error/cameraAlertsError — отклоняет ожидающую правку; без ожидания — сообщение
    handleError({ dispatch, rootGetters }, payload = {}) {
      const err = Object.assign(new Error(payload.message || 'Настройки камеры не сохранены'), { code: payload.code || 'CAMERA_ALERT_ERROR' });
      if (!settle('reject', err)) {
        dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
      }
      if (rootGetters.dID) dispatch('request').catch((e) => logger.warn('[cameraAlerts] перезапрос:', e.message));
    },

    async request({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID) return;
      await dispatch('websocket/send', { type: 'get', request: 'cameraAlerts', name: dID, payload: {} }, { root: true });
    },

    openEditor({ commit }, cameraId) {
      commit('OPEN', cameraId);
    },

    closeEditor({ commit }) {
      commit('CLOSE');
    },

    save({ dispatch, rootGetters }, { cameraId, settings }) {
      const run = async () => {
        const dID = rootGetters.dID;
        if (!dID) throw Object.assign(new Error('Нет сессии'), { code: 'NO_SESSION' });
        const result = new Promise((resolve, reject) => {
          const timer = setTimeout(() => settle('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), SAVE_TIMEOUT_MS);
          waiter = { resolve, reject, timer };
        });
        try {
          await dispatch('websocket/send', { type: 'post', request: 'cameraAlerts', name: dID, payload: { cameraId, settings } }, { root: true });
        } catch (e) {
          settle('reject', e);
        }
        const r = await result;
        logger.info(`[cameraAlerts] - ${cameraId}: сохранено, вкладок ${r.delivered ?? '—'}`);
        return r;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
  },

  getters: {
    loaded: (state) => state.loaded,
    editor: (state) => state.editor,
    settingsOf: (state) => (cameraId) => ({ ...DEFAULT_SETTINGS, ...(state.items[cameraId] || {}) }),
  },
};
