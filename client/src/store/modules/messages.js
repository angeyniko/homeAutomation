// store/modules/messages.js
// Оповещения от Node-RED и служб сервера (docs сервера: rules.md, «Правила для NodeRED» → notify):
// «Нет связи с устройством», «Связь восстановлена», оповещения сценариев и своей логики.
// Это не уведомления по условиям (store/modules/notifications.js): у оповещения нет состояния
// «включено/сброшено», это событие с текстом и важностью.
//
// Сообщение сервера: { type: 'message', request: 'notify', name: dID, time,
//                      payload: { id, level, severity, message, title?, room?, item_name?, source } }
// Живые сообщения → журнал и всплывающая карточка; история (get/messages → { items }) —
// при входе и после переподключения, без карточек: пропущенное за время обрыва видно в журнале.
// Прочитанное: время самого нового просмотренного сообщения в localStorage (messagesRead:<dID>).
import logger from './logger';

export const SEVERITIES = {
  alarm: { label: 'Тревога', rank: 3, toastMs: 0 },        // висит, пока не закроют
  warning: { label: 'Внимание', rank: 2, toastMs: 12000 },
  ok: { label: 'Норма', rank: 1, toastMs: 6000 },
  info: { label: 'Информация', rank: 0, toastMs: 6000 },
};
const MAX_ITEMS = 100;
const MAX_TOASTS = 4;
const readKey = (dID) => `messagesRead:${dID}`;
const toastTimers = new Map(); // id → таймер автозакрытия (вне Vuex: не реактивно)

// Сообщение сервера → элемент журнала
export function toItem(msg) {
  const p = msg?.payload;
  if (!p || typeof p.message !== 'string' || !p.message) return null;
  const severity = SEVERITIES[p.severity] ? p.severity : 'info';
  return {
    id: String(p.id || `${msg.time}|${p.message}`),
    time: msg.time || new Date().toISOString(),
    severity,
    title: p.title || '',
    message: p.message,
    room: p.room || '',
    item_name: p.item_name || '',
    source: p.source || '',
  };
}

function loadRead(dID) {
  try { return localStorage.getItem(readKey(dID)) || ''; } catch { return ''; }
}

const initialState = () => ({
  items: [],      // старые → новые
  loaded: false,
  lastRead: '',   // ISO-время последнего просмотренного
  toasts: [],     // id сообщений, показанных карточками
});

export default {
  namespaced: true,
  state: initialState,

  mutations: {
    RESET(state) {
      for (const t of toastTimers.values()) clearTimeout(t);
      toastTimers.clear();
      Object.assign(state, initialState());
    },
    ADD(state, items) {
      const known = new Set(state.items.map((i) => i.id));
      const fresh = items.filter((i) => i && !known.has(i.id));
      if (!fresh.length) return;
      state.items = [...state.items, ...fresh]
        .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
        .slice(-MAX_ITEMS);
    },
    SET_LOADED(state, v) { state.loaded = v; },
    SET_LAST_READ(state, v) { state.lastRead = v || ''; },
    SHOW_TOAST(state, id) {
      if (state.toasts.includes(id)) return;
      state.toasts = [id, ...state.toasts].slice(0, MAX_TOASTS);
    },
    HIDE_TOAST(state, id) {
      state.toasts = state.toasts.filter((t) => t !== id);
    },
  },

  actions: {
    request({ dispatch, rootGetters }) {
      const dID = rootGetters.dID;
      if (!dID) return null;
      return dispatch('websocket/send', { type: 'get', request: 'messages', name: dID }, { root: true });
    },

    handleResponse({ commit, rootGetters }, response) {
      if (response?.request !== 'messages') return false;
      const dID = rootGetters.dID;
      commit('SET_LAST_READ', loadRead(dID));
      const items = (response.payload?.items || []).filter((m) => !m.name || m.name === dID).map(toItem);
      commit('ADD', items);
      commit('SET_LOADED', true);
      return true;
    },

    // Живое сообщение: в журнал и карточкой
    handleIncoming({ state, commit, dispatch, rootGetters }, msg) {
      if (msg?.request !== 'notify' || msg.name !== rootGetters.dID) return;
      const item = toItem(msg);
      if (!item) {
        logger.warn('[messages] - сообщение без текста:', msg);
        return;
      }
      if (!state.lastRead) commit('SET_LAST_READ', loadRead(rootGetters.dID));
      const isNew = !state.items.some((i) => i.id === item.id);
      commit('ADD', [item]);
      if (!isNew) return;
      commit('SHOW_TOAST', item.id);
      const ms = SEVERITIES[item.severity].toastMs;
      if (ms > 0) toastTimers.set(item.id, setTimeout(() => dispatch('hideToast', item.id), ms));
    },

    hideToast({ commit }, id) {
      clearTimeout(toastTimers.get(id));
      toastTimers.delete(id);
      commit('HIDE_TOAST', id);
    },

    // Журнал открыт: всё прочитано, карточки больше не нужны
    markAllRead({ state, commit, dispatch, rootGetters }) {
      const newest = state.items[state.items.length - 1];
      if (newest && newest.time > state.lastRead) {
        commit('SET_LAST_READ', newest.time);
        try { localStorage.setItem(readKey(rootGetters.dID), newest.time); } catch (e) {
          logger.warn('[messages] localStorage:', e.message);
        }
      }
      for (const id of [...state.toasts]) dispatch('hideToast', id);
    },
  },

  getters: {
    list: (state) => [...state.items].reverse(),                 // новые сверху
    unreadCount: (state) => state.items.filter((i) => i.time > state.lastRead).length,
    isUnread: (state) => (item) => item.time > state.lastRead,
    toasts: (state) => state.toasts.map((id) => state.items.find((i) => i.id === id)).filter(Boolean),
    loaded: (state) => state.loaded,
  },
};
