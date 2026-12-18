// services/cameraAlertService.js
// Настройки камер «что делать при движении» для приложения (docs/camera-alerts.md):
//   get/cameraAlerts  → response/cameraAlerts { items: { cameraId: settings } } — только видимые сессии камеры
//   post/cameraAlerts { cameraId, settings } → запись, затем response/cameraAlerts всем сессиям объекта
//                       (каждой — её камеры) и автору response/cameraAlertsSuccess
// Обработку события камеры по этим настройкам выполняет motionClipService.
'use strict';

const WebSocket = require('ws');
const logger = require('./logger.js');
const { withDefaults } = require('./cameraAlertStore.js');

function serviceError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function createCameraAlertService({ store, wsManager, auth, listCameras }) {
  // Настройки камер, которые видит сессия (без записи — значения по умолчанию)
  async function getForSession(session) {
    const saved = await store.list(session.dID);
    const items = {};
    for (const cam of listCameras(session)) items[cam.id] = withDefaults(saved[cam.id]);
    return { items };
  }

  function broadcast(dID) {
    let sent = 0;
    for (const { clientId, connection } of wsManager.getUserConnections('VUE_connections', dID)) {
      const session = auth.getSession(clientId);
      if (!session || session.dID !== dID) continue;
      if (!connection.ws || connection.ws.readyState !== WebSocket.OPEN) continue;
      getForSession(session)
        .then((payload) => connection.ws.send(JSON.stringify({ type: 'response', request: 'cameraAlerts', name: dID, payload })))
        .catch((e) => logger.logErrorMessage(`[cameraAlertService] - broadcast → ${clientId}: ${e.message}`));
      sent++;
    }
    return sent;
  }

  async function change(session, { cameraId, settings } = {}, actor) {
    if (!listCameras(session).some((c) => c.id === cameraId)) {
      throw serviceError('CAMERA_NOT_FOUND', 'Камера не найдена или нет доступа');
    }
    await store.save(session.dID, cameraId, settings, actor);
    logger.logInfoMessage(`[cameraAlertService] - ${session.dID}/${cameraId}: настройки движения изменены (${actor?.username || '—'})`);
    return { cameraId, delivered: broadcast(session.dID) };
  }

  return { getForSession, change, broadcast };
}

let instance = null;
function get() {
  if (!instance) {
    const videoHub = require('./videoHub.js');
    instance = createCameraAlertService({
      store: require('./cameraAlertStore.js').createCameraAlertStore(),
      wsManager: require('../classes/wsManager.js'),
      auth: require('./auth.js'),
      listCameras: (session) => videoHub.listCameras(session),
    });
  }
  return instance;
}

module.exports = { createCameraAlertService, get };
