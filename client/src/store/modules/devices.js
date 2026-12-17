// store/modules/devices.js
// Устройства объекта (редактор, уровень 3). Хозяин devices.json — Node-RED: он присылает серверу
// описание (manifest), сервер хранит копию и пересылает правки обратно в Node-RED.
//   manifest — { version, source, warnings, rooms, devices: [{ id, title, room, points }], config }
//              config — текст devices.json: по нему редактируются устройства и комнаты
//   notInManifest — параметры config-файла сервера, которых нет в описании (удалены или из Modbus)
//
// save() — промис: resolve — response/devicesEditSuccess, reject — error/devicesEditError
// (Error с code и warnings: CONFLICT, INVALID, NODERED_OFFLINE, TIMEOUT…). Правки идут по одной.
// Новое описание сервер присылает сам (response/devices), когда Node-RED перечитает файл.
import logger from './logger';

const SAVE_TIMEOUT_MS = 20000;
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
  manifest: null,
  notInManifest: [],
  loaded: false,
});

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    SET(state, payload) {
      state.manifest = payload?.manifest || null;
      state.notInManifest = Array.isArray(payload?.notInManifest) ? payload.notInManifest : [];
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
      await dispatch('websocket/send', { type: 'get', request: 'devices', name: dID, payload: {} }, { root: true });
    },

    handleResponse({ commit }, response) {
      const request = response?.request;
      if (request === 'devices') {
        commit('SET', response.payload);
        return true;
      }
      if (request === 'devicesEditSuccess') {
        settle('resolve', response.payload || {});
        return true;
      }
      return false;
    },

    // error/devicesEditError — отклоняет ожидающую правку
    handleError({ dispatch }, payload = {}) {
      const err = Object.assign(new Error(payload.message || 'Правка не сохранена'), {
        code: payload.code || 'DEVICES_EDIT_ERROR',
        warnings: payload.warnings || [],
      });
      if (!settle('reject', err)) {
        dispatch('popup/show', { message: err.message, type: 'error', duration: 4000 }, { root: true });
      }
      if (err.code === 'CONFLICT') dispatch('request').catch((e) => logger.warn('[devices] перезапрос:', e.message));
    },

    // action: add (device) | edit (id, device) | delete (id) | rooms (rooms)
    save({ dispatch, state, rootGetters }, change) {
      const run = async () => {
        const dID = rootGetters.dID;
        if (!dID) throw Object.assign(new Error('Нет сессии'), { code: 'NO_SESSION' });
        if (!state.manifest) throw Object.assign(new Error('Описание устройств ещё не получено'), { code: 'NOT_LOADED' });
        const result = new Promise((resolve, reject) => {
          const timer = setTimeout(() => settle('reject', Object.assign(new Error('Сервер не ответил'), { code: 'TIMEOUT' })), SAVE_TIMEOUT_MS);
          waiter = { resolve, reject, timer };
        });
        try {
          await dispatch('websocket/send', {
            type: 'post', request: 'devicesEdit', name: dID,
            payload: { ...change, baseVersion: state.manifest.version },
          }, { root: true });
        } catch (e) {
          settle('reject', e);
        }
        const r = await result;
        logger.info(`[devices] - ${change.action}: ${r.what || ''}`);
        return r;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
  },

  getters: {
    loaded: (state) => state.loaded,
    manifest: (state) => state.manifest,
    notInManifest: (state) => state.notInManifest,
    config: (state) => state.manifest?.config || null,
    rooms: (state) => state.manifest?.config?.rooms || state.manifest?.rooms || {},
    // Исходные описания устройств (как в devices.json) — для редактора
    rawDevices: (state) => (Array.isArray(state.manifest?.config?.devices) ? state.manifest.config.devices : []),
    rawById: (state, getters) => (id) => getters.rawDevices.find((d) => d && String(d.id) === String(id)) || null,
    // Все точки объекта: «request|room|item_name» → id устройства (проверка повторов в редакторе)
    pointOwners: (state) => {
      const map = {};
      for (const d of state.manifest?.devices || []) {
        for (const p of d.points || []) map[`${p.request}|${p.room}|${p.item_name}`] = d.id;
      }
      return map;
    },
  },
};
