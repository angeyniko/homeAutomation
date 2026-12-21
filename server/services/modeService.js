// services/modeService.js
// Режимы работы объекта (docs/modes.md): правка из приложения и Telegram, доставка в Node-RED.
//
//   Vue post/modes, Telegram /mode ─▶ change ─▶ modeStore (<dID>_modes.json)
//                                          ├─▶ response/modes — всем Vue этого dID (видят все уровни)
//                                          ├─▶ post/modes     — соединениям Node-RED этого dID
//                                          └─▶ Telegram — о смене «Охраны» всем подключившим бота
//   Node-RED init/init_ws ─▶ sendToNodeRED: текущие режимы (файла нет — создаётся с «Все дома»)
'use strict';

const WebSocket = require('ws');
const logger = require('./logger.js');
const modes = require('./modeStore.js');
const bus = require('./eventBus.js');

const SOURCE_TEXT = { app: 'приложение', telegram: 'Telegram', cli: 'консоль', default: 'по умолчанию' };

function createModeService({ store, wsManager, auth, userStore = null, getTelegram = () => null, onChange = () => {} }) {
  function send(ws, raw) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(raw);
    return true;
  }

  // Клиенту — без длинного журнала: состояние и 10 последних изменений
  const publicState = (state) => ({ ...state, history: (state.history || []).slice(0, 10) });

  function broadcastToVue(dID, state) {
    const raw = JSON.stringify({ type: 'response', request: 'modes', name: dID, payload: publicState(state) });
    let sent = 0;
    for (const { clientId, connection } of wsManager.getUserConnections('VUE_connections', dID)) {
      const s = auth.getSession(clientId);
      if (!s || s.dID !== dID) continue;
      try {
        if (send(connection.ws, raw)) sent++;
      } catch (e) {
        logger.logErrorMessage(`[modeService] - modes → ${clientId}: ${e.message}`);
      }
    }
    return sent;
  }

  function pushToNodeRED(dID, state) {
    const payload = { active: state.active, changedAt: state.changedAt, changedBy: state.changedBy };
    const raw = JSON.stringify({ type: 'post', request: 'modes', name: dID, payload, time: new Date().toString() });
    let sent = 0;
    for (const { clientId, connection } of wsManager.getUserConnections('nRED_connections', dID)) {
      try {
        if (send(connection.ws, raw)) sent++;
      } catch (e) {
        logger.logErrorMessage(`[modeService] - modes → NodeRED ${clientId}: ${e.message}`);
      }
    }
    if (!sent) logger.logInfoMessage(`[modeService] - ${dID}: Node-RED не подключён, режимы уйдут при подключении`);
    return sent;
  }

  // «Охрана» — событие безопасности: о смене сообщаем в Telegram всем пользователям объекта
  async function notifyTelegram(dID, payload) {
    const tg = getTelegram();
    if (!tg || !userStore) return 0;
    const users = (await userStore.findUsersForNotification({ dID, minLevel: 1 }))
      .filter((u) => u.telegram?.chatId && u.notify?.telegram !== false);
    return users.length ? tg.sendToUsers(users, { name: dID, payload }) : 0;
  }

  async function getState(dID) {
    return publicState(await store.get(dID));
  }

  async function sendToNodeRED(dID) {
    return pushToNodeRED(dID, await store.get(dID));
  }

  // request: { mode, on } | { active }; source: app | telegram | cli
  async function change(dID, request, actor = null, source = 'app') {
    const { state, changed, off, prev = [] } = await store.change(dID, request, actor, source);
    if (!changed) return { state: publicState(state), changed, delivered: 0 };
    broadcastToVue(dID, state);
    const delivered = pushToNodeRED(dID, state);
    // Уведомления с условием «режим» — перепроверить сразу, не ждать таймера
    try {
      Promise.resolve(onChange(dID, state)).catch((e) => logger.logErrorMessage(`[modeService] - onChange ${dID}: ${e.message}`));
    } catch (e) {
      logger.logErrorMessage(`[modeService] - onChange ${dID}: ${e.message}`);
    }
    const text = modes.describeChange({ ...request, off }, state.active);
    bus.emit('modes', { dID, active: state.active, text, actor: actor?.username || null, source });
    logger.logInfoMessage(
      `[modeService] - ${dID}: ${text}; активны: ${state.active.join(', ') || '—'} ` +
      `(${actor?.username || '—'}, ${SOURCE_TEXT[source] || source}), Node-RED: ${delivered}`
    );
    const guardBefore = prev.includes('guard');
    const guardOn = state.active.includes('guard');
    if (guardOn !== guardBefore) {
      notifyTelegram(dID, {
        title: 'Режимы',
        severity: guardOn ? 'warning' : 'info',
        message: `${guardOn ? '🛡️ Охрана включена' : '🔓 Охрана выключена'}` +
          ` (${actor?.username ? `${actor.username}, ` : ''}${SOURCE_TEXT[source] || source})`,
      }).catch((e) => logger.logErrorMessage(`[modeService] - Telegram ${dID}: ${e.message}`));
    }
    return { state: publicState(state), changed, delivered };
  }

  return { getState, change, sendToNodeRED, broadcastToVue, pushToNodeRED };
}

let instance = null;

function get() {
  if (!instance) {
    instance = createModeService({
      store: modes.createModeStore(),
      wsManager: require('../classes/wsManager.js'),
      auth: require('./auth.js'),
      userStore: require('./userStore.js'),
      getTelegram: () => require('./telegramService.js').get(),
      onChange: (dID, state) => {
        // Сценарии с условием «режим» — пересчитать сразу (автоматика сервера)
        require('./automationService.js').get().onModes(dID, state.active);
        return require('./notificationService.js').get().checkDID(dID);
      },
    });
  }
  return instance;
}

module.exports = { createModeService, get };
