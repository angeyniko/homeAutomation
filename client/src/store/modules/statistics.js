// store/modules/statistics.js
// Статистика (docs/statistics.md): включена, только если сервер прислал features.statistics при входе.
//   config   — что записывается: { version, params, regulators, events, views } (response 'statisticsConfig';
//              сервер присылает его на get и всем вкладкам dID после каждой правки)
//   settings — сроки хранения и период записи сервера (только показать)
//   info     — размер и серии (get statisticsInfo)
// Данные графика и журнал не хранятся здесь: query() и events() возвращают промис с ответом.
// save() — правки по одной, промис ждёт statisticsConfigSuccess / statisticsConfigError.
import logger from './logger';

const TIMEOUT_MS = 20000;
const emptyConfig = () => ({ version: 2, params: {}, regulators: {}, events: {}, views: [] });

let saveWaiter = null;
let chain = Promise.resolve();
const requests = new Map(); // reqId → { resolve, reject, timer, kind }
let seq = 0;

function settleSave(fn, arg) {
  if (!saveWaiter) return false;
  const w = saveWaiter;
  saveWaiter = null;
  clearTimeout(w.timer);
  fn === 'resolve' ? w.resolve(arg) : w.reject(arg);
  return true;
}

function settleRequest(reqId, fn, arg) {
  const r = requests.get(reqId);
  if (!r) return false;
  requests.delete(reqId);
  clearTimeout(r.timer);
  fn === 'resolve' ? r.resolve(arg) : r.reject(arg);
  return true;
}

// Ошибка get без reqId (сервер не дошёл до разбора) — первому ожидающему этого вида
function settleFirst(kind, err) {
  for (const [id, r] of requests) {
    if (r.kind === kind) return settleRequest(id, 'reject', err);
  }
  return false;
}

const initialState = () => ({
  config: emptyConfig(),
  settings: null,
  notes: [],
  loaded: false,
  info: null,
});

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET_CONFIG(state, payload) {
      const c = payload?.config && typeof payload.config === 'object' ? payload.config : emptyConfig();
      state.config = {
        ...emptyConfig(), ...c, params: c.params || {}, regulators: c.regulators || {}, events: c.events || {}, views: c.views || [],
      };
      if (payload?.settings) state.settings = payload.settings;
      state.notes = Array.isArray(payload?.notes) ? payload.notes : [];
      state.loaded = true;
    },
    SET_INFO(state, info) {
      state.info = info && typeof info === 'object' ? info : null;
    },
    RESET(state) {
      Object.assign(state, initialState());
      settleSave('reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
      for (const id of [...requests.keys()]) settleRequest(id, 'reject', Object.assign(new Error('Сессия завершена'), { code: 'RESET' }));
    },
  },

  getters: {
    enabled: (state, getters, rootState, rootGetters) => Boolean(rootGetters['service/features']?.statistics),
    loaded: (state) => state.loaded,
    config: (state) => state.config,
    settings: (state) => state.settings,
    notes: (state) => state.notes,
    info: (state) => state.info,
    ruleOf: (state) => (room, item) => state.config.params[`${room}|${item}`] || null,
    regulatorOn: (state) => (id) => Boolean(state.config.regulators[id]?.enabled),
    views: (state) => state.config.views,
  },

  actions: {
    handleResponse({ commit }, response) {
      const request = response?.request;
      const p = response?.payload;
      switch (request) {
        case 'statisticsConfig':
          commit('SET_CONFIG', p);
          return true;
        case 'statisticsConfigSuccess':
          settleSave('resolve', p || {});
          return true;
        case 'statisticsQuery':
        case 'statisticsEvents':
          if (!settleRequest(p?.reqId, 'resolve', p)) logger.dev(`[statistics] - ${request}: запрос ${p?.reqId} уже не ждут`);
          return true;
        case 'statisticsInfo':
          commit('SET_INFO', p);
          return true;
        default:
          return false;
      }
    },

    // Ошибки сервера: statisticsConfigError (правка), statisticsQueryError, statisticsEventsError, …
    handleError({ dispatch }, { request, payload = {} }) {
      const err = Object.assign(new Error(payload.message || 'Ошибка статистики'), { code: payload.code || 'STATISTICS_ERROR' });
      if (request === 'statisticsConfigError') {
        if (!settleSave('reject', err)) dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
        return;
      }
      const kind = request.replace(/Error$/, '');
      if (!settleFirst(kind, err)) logger.warn(`[statistics] - ${request}: ${err.message}`);
    },

    async request({ dispatch, getters, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID || !getters.enabled) return;
      await dispatch('websocket/send', { type: 'get', request: 'statisticsConfig', name: dID, payload: {} }, { root: true });
    },

    async requestInfo({ dispatch, getters, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID || !getters.enabled) return;
      await dispatch('websocket/send', { type: 'get', request: 'statisticsInfo', name: dID, payload: {} }, { root: true });
    },

    // kind: statisticsQuery | statisticsEvents → промис с ответом сервера
    ask({ dispatch, getters, rootGetters }, { kind, payload }) {
      const dID = rootGetters.dID;
      if (!dID || !getters.enabled) return Promise.reject(Object.assign(new Error('Статистика выключена'), { code: 'STATISTICS_DISABLED' }));
      const reqId = `${Date.now().toString(36)}-${++seq}`;
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => settleRequest(reqId, 'reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), TIMEOUT_MS);
        requests.set(reqId, { resolve, reject, timer, kind });
      });
      dispatch('websocket/send', { type: 'get', request: kind, name: dID, payload: { ...payload, reqId } }, { root: true })
        .catch((e) => settleRequest(reqId, 'reject', e));
      return result;
    },

    // { series: [ключи], from, to (секунды) | period, points, events: true | [типы] }
    query({ dispatch }, payload) {
      return dispatch('ask', { kind: 'statisticsQuery', payload });
    },

    // { from, to, types?, refs?, limit }
    events({ dispatch }, payload) {
      return dispatch('ask', { kind: 'statisticsEvents', payload });
    },

    // action: param | deleteParam | regulator | events | view | deleteView
    save({ dispatch, rootGetters }, { action, configData }) {
      const run = async () => {
        const dID = rootGetters.dID;
        if (!dID) throw Object.assign(new Error('Нет сессии'), { code: 'NO_SESSION' });
        const result = new Promise((resolve, reject) => {
          const timer = setTimeout(() => settleSave('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), TIMEOUT_MS);
          saveWaiter = { resolve, reject, timer };
        });
        try {
          await dispatch('websocket/send', {
            type: 'post', request: 'statisticsConfig', name: dID, payload: { action, configData },
          }, { root: true });
        } catch (e) {
          settleSave('reject', e);
        }
        const r = await result;
        logger.info(`[statistics] - ${action} ${r.id || ''}`);
        return r;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
  },
};
