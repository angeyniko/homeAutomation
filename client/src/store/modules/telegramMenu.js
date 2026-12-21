// store/modules/telegramMenu.js
// Что видно в меню Telegram-бота (server/docs/telegram.md, «Меню /info»; экран «Telegram-бот», уровень 3+).
//   hidden — { rooms, groups, items, cameras }: скрытые комнаты, группы параметров (базовые ключи), отдельные
//            параметры «<room>|<section>|<item>», камеры. Ответ 'telegramMenu' — на get и всем окнам 3+ после правки.
// save() возвращает промис: resolve — response/telegramMenuSuccess, reject — error/telegramMenuError или TIMEOUT.
import logger from './logger';
import { emptyHidden, normalizeHidden } from '@/utils/telegramMenu';

const SAVE_TIMEOUT_MS = 15000;
export const MENU_EDIT_LEVEL = 3;
let waiter = null;

function settle(fn, arg) {
  if (!waiter) return false;
  const w = waiter;
  waiter = null;
  clearTimeout(w.timer);
  fn === 'resolve' ? w.resolve(arg) : w.reject(arg);
  return true;
}

const initialState = () => ({ hidden: emptyHidden(), updatedAt: null, updatedBy: null, loaded: false });

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET(state, payload = {}) {
      state.hidden = normalizeHidden(payload.hidden);
      state.updatedAt = payload.updatedAt || null;
      state.updatedBy = payload.updatedBy || null;
      state.loaded = true;
    },
    RESET(state) {
      Object.assign(state, initialState());
      settle('reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
    },
  },

  actions: {
    handleResponse({ commit }, response) {
      const request = response?.request;
      if (request === 'telegramMenu') {
        commit('SET', response.payload || {});
        return true;
      }
      if (request === 'telegramMenuSuccess') {
        commit('SET', response.payload || {});
        settle('resolve', response.payload || {});
        return true;
      }
      return false;
    },

    handleError({ dispatch }, payload = {}) {
      const err = Object.assign(new Error(payload.message || 'Настройка меню не сохранена'), { code: payload.code || 'MENU_ERROR' });
      if (!settle('reject', err)) {
        dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
      }
    },

    async request({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID || (rootGetters.level || 0) < MENU_EDIT_LEVEL) return;
      await dispatch('websocket/send', { type: 'get', request: 'telegramMenu', name: dID, payload: {} }, { root: true });
    },

    async save({ dispatch, rootGetters }, hidden) {
      const dID = rootGetters.dID;
      if (!dID) throw Object.assign(new Error('Нет сессии'), { code: 'NO_SESSION' });
      settle('reject', Object.assign(new Error('Заменено новым сохранением'), { code: 'REPLACED' }));
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => settle('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), SAVE_TIMEOUT_MS);
        waiter = { resolve, reject, timer };
      });
      try {
        await dispatch('websocket/send', { type: 'post', request: 'telegramMenu', name: dID, payload: { hidden: normalizeHidden(hidden) } }, { root: true });
      } catch (e) {
        settle('reject', e);
      }
      const r = await result;
      logger.info('[telegramMenu] - сохранено');
      return r;
    },
  },

  getters: {
    hidden: (state) => state.hidden,
    loaded: (state) => state.loaded,
    updatedAt: (state) => state.updatedAt,
    updatedBy: (state) => state.updatedBy,
  },
};
