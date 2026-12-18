// store/modules/paramTitles.js
// Свои названия параметров объекта (server/docs/param-titles.md).
//   items — { "<room>|<section>|<item>": title } (response 'paramTitles': на get/paramTitles и всем
//           окнам объекта после каждой правки). Наложение на конфигурацию — config/SET_PARAM_TITLES.
// save() возвращает промис: resolve — response/paramTitlesSuccess, reject — error/paramTitlesError или TIMEOUT.
import logger from './logger';
import { titleKey } from '@/utils/paramTitles';

const SAVE_TIMEOUT_MS = 15000;
export const TITLE_EDIT_LEVEL = 3;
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

const initialState = () => ({ items: {}, loaded: false });

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET(state, items) {
      state.items = items && typeof items === 'object' ? items : {};
      state.loaded = true;
    },
    RESET(state) {
      Object.assign(state, initialState());
      settle('reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
    },
  },

  actions: {
    handleResponse({ commit, rootGetters }, response) {
      const request = response?.request;
      if (request === 'paramTitles') {
        const items = response.payload?.items || {};
        commit('SET', items);
        commit('config/SET_PARAM_TITLES', { dID: response.name || rootGetters.dID, items }, { root: true });
        return true;
      }
      if (request === 'paramTitlesSuccess') {
        settle('resolve', response.payload || {});
        return true;
      }
      return false;
    },

    handleError({ dispatch }, payload = {}) {
      const err = Object.assign(new Error(payload.message || 'Название не сохранено'), { code: payload.code || 'TITLE_ERROR' });
      if (!settle('reject', err)) {
        dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
      }
    },

    async request({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID) return;
      await dispatch('websocket/send', { type: 'get', request: 'paramTitles', name: dID, payload: {} }, { root: true });
    },

    // title '' — вернуть стандартное название
    save({ dispatch, rootGetters }, { room, section, item, title }) {
      const run = async () => {
        const dID = rootGetters.dID;
        if (!dID) throw Object.assign(new Error('Нет сессии'), { code: 'NO_SESSION' });
        const result = new Promise((resolve, reject) => {
          const timer = setTimeout(() => settle('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), SAVE_TIMEOUT_MS);
          waiter = { resolve, reject, timer };
        });
        try {
          await dispatch('websocket/send', { type: 'post', request: 'paramTitles', name: dID, payload: { room, section, item, title } }, { root: true });
        } catch (e) {
          settle('reject', e);
        }
        const r = await result;
        logger.info(`[paramTitles] - ${titleKey(room, section, item)}: «${title || 'стандартное'}»`);
        return r;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
  },

  getters: {
    items: (state) => state.items,
    titleOf: (state) => (room, section, item) => state.items[titleKey(room, section, item)] || '',
  },
};
