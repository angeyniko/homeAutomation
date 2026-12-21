// store/modules/regulators.js
// Регуляторы (docs/regulators.md) и состояние автоматики объекта: сервер хранит и выполняет.
//   data    — файл регуляторов dID: { settings, regulators: { id: регулятор } } (response 'regulators';
//             сервер присылает его на get/regulators и всем вкладкам dID после каждой правки)
//   runtime — состояние автоматики (response 'scenariosState'): регуляторы, сценарии, журнал
//
// save() — как у сценариев: правки по одной, промис ждёт regulatorsSuccess / regulatorsError.
import logger from './logger';
import { DEFAULT_SETTINGS } from '@/utils/regulatorModel';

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
  data: { settings: { ...DEFAULT_SETTINGS }, regulators: {} },
  loaded: false,
  runtime: null,
  runtimeAt: 0,
});

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET_DATA(state, data) {
      const d = data && typeof data === 'object' ? data : {};
      state.data = {
        settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) },
        regulators: d.regulators && typeof d.regulators === 'object' ? d.regulators : {},
      };
      state.loaded = true;
    },
    SET_RUNTIME(state, payload) {
      state.runtime = payload && typeof payload === 'object' ? payload : null;
      state.runtimeAt = Date.now();
    },
    RESET(state) {
      Object.assign(state, initialState());
      settle('reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
    },
  },

  actions: {
    handleResponse({ commit }, response) {
      const request = response?.request;
      if (request === 'regulators') {
        commit('SET_DATA', response.payload);
        return true;
      }
      if (request === 'scenariosState') {
        commit('SET_RUNTIME', response.payload);
        return true;
      }
      if (request === 'regulatorsSuccess') {
        settle('resolve', response.payload || {});
        return true;
      }
      return false;
    },

    handleError({ dispatch, rootGetters }, payload = {}) {
      const err = Object.assign(new Error(payload.message || 'Регулятор не сохранён'), { code: payload.code || 'REGULATOR_ERROR' });
      if (!settle('reject', err)) {
        dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
      }
      if (rootGetters.dID) dispatch('request').catch((e) => logger.warn('[regulators] перезапрос:', e.message));
    },

    async request({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID) return;
      await dispatch('websocket/send', { type: 'get', request: 'regulators', name: dID, payload: {} }, { root: true });
    },

    // Состояние автоматики (уровень 2): регуляторы и сценарии в работе, журнал
    async requestState({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID || (rootGetters.level || 0) < 2) return;
      await dispatch('websocket/send', { type: 'get', request: 'scenariosState', name: dID, payload: {} }, { root: true });
    },

    // action: create | edit | delete | enable | settings
    save({ dispatch, rootGetters }, { action, configData }) {
      const run = async () => {
        const dID = rootGetters.dID;
        if (!dID) throw Object.assign(new Error('Нет сессии'), { code: 'NO_SESSION' });
        const result = new Promise((resolve, reject) => {
          const timer = setTimeout(() => settle('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), SAVE_TIMEOUT_MS);
          waiter = { resolve, reject, timer };
        });
        try {
          await dispatch('websocket/send', {
            type: 'post', request: 'regulators', name: dID, payload: { action, configData },
          }, { root: true });
        } catch (e) {
          settle('reject', e);
        }
        const r = await result;
        logger.info(`[regulators] - ${action} ${r.id || ''}`);
        // Новое состояние — сразу, не ждать следующего опроса
        dispatch('requestState').catch(() => {});
        return r;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
  },

  getters: {
    loaded: (state) => state.loaded,
    settings: (state) => state.data.settings,
    list: (state) => Object.values(state.data.regulators)
      .filter((r) => r && typeof r === 'object')
      .sort((a, b) => String(a.room).localeCompare(String(b.room)) || String(a.title).localeCompare(String(b.title), 'ru')),
    byId: (state) => (id) => (Object.prototype.hasOwnProperty.call(state.data.regulators, id) ? state.data.regulators[id] : null),
    runtime: (state) => state.runtime,
    stateOf: (state) => (id) => (state.runtime?.regulators || []).find((r) => r.id === id) || null,
    errorsOf: (state) => (id) => state.runtime?.regulatorsInvalid?.[id] || null,
    // Состояние регуляторов комнаты — для карточки комнаты
    roomStates: (state) => (room) => (state.runtime?.regulators || []).filter((r) => r.room === room && r.enabled),
    scenarioStateOf: (state) => (id) => (state.runtime?.scenarios || []).find((s) => s.id === id) || null,
    scenarioErrorsOf: (state) => (id) => state.runtime?.invalid?.[id] || null,
  },
};
