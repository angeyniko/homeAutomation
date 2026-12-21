// services/regulatorService.js
// Регуляторы: правка из приложения (docs/regulators.md).
//
//   Vue post/regulators ─▶ applyChange ─▶ regulatorStore (<dID>_regulators.json)
//                                     ├─▶ response/regulators — всем Vue этого dID с уровнем ≥ 2
//                                     └─▶ automationService.onRegulators — выполнение на сервере
// Node-RED регуляторов не получает: он только слой устройств.
'use strict';

const WebSocket = require('ws');
const logger = require('./logger.js');

const VIEW_LEVEL = 2; // как get/regulators в REQUIRED_LEVEL

function createRegulatorService({ store, wsManager, auth, onChange = () => {} }) {
  function broadcastToVue(dID, data) {
    const raw = JSON.stringify({ type: 'response', request: 'regulators', name: dID, payload: data });
    let sent = 0;
    for (const { clientId, connection } of wsManager.getUserConnections('VUE_connections', dID)) {
      const s = auth.getSession(clientId);
      if (!s || s.dID !== dID || s.level < VIEW_LEVEL) continue;
      try {
        if (connection.ws && connection.ws.readyState === WebSocket.OPEN) {
          connection.ws.send(raw);
          sent++;
        }
      } catch (e) {
        logger.logErrorMessage(`[regulatorService] - regulators → ${clientId}: ${e.message}`);
      }
    }
    return sent;
  }

  // action: create | edit | delete | enable | settings
  async function applyChange(dID, action, configData = {}, actor = null) {
    let result;
    switch (action) {
      case 'create': result = await store.save(dID, configData, actor, { mustBeNew: true }); break;
      case 'edit': result = await store.save(dID, configData, actor, { mustExist: true }); break;
      case 'delete': result = await store.remove(dID, configData.id); break;
      case 'enable': result = await store.setEnabled(dID, configData.id, configData.enabled, actor); break;
      case 'settings': result = await store.saveSettings(dID, configData); break;
      default: {
        const e = new Error(`Неизвестное действие: ${action} (create | edit | delete | enable | settings)`);
        e.code = 'BAD_ACTION';
        throw e;
      }
    }
    broadcastToVue(dID, result.data);
    try {
      Promise.resolve(onChange(dID, result.data)).catch((e) => logger.logErrorMessage(`[regulatorService] - автоматика ${dID}: ${e.message}`));
    } catch (e) {
      logger.logErrorMessage(`[regulatorService] - автоматика ${dID}: ${e.message}`);
    }
    logger.logInfoMessage(`[regulatorService] - ${dID}: ${action} ${result.id || ''} (${actor?.username || '—'})`);
    return result;
  }

  return { applyChange, broadcastToVue };
}

let instance = null;

function get() {
  if (!instance) {
    instance = createRegulatorService({
      store: require('./regulatorStore.js').createRegulatorStore(),
      wsManager: require('../classes/wsManager.js'),
      auth: require('./auth.js'),
      onChange: (dID, data) => require('./automationService.js').get().onRegulators(dID, data),
    });
  }
  return instance;
}

module.exports = { createRegulatorService, get, VIEW_LEVEL };
