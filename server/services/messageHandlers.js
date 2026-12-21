// services/messageHandlers.js
'use strict';

const logger    = require('./logger.js');
const userStore = require('./userStore.js');
const auth      = require('./auth');
const cfg       = require('./authConfig');
const serviceConfig = require('./serviceConfig.js');
const wsManager = require('../classes/wsManager');
const notifyService   = require('./notifyService.js');
const telegramService = require('./telegramService.js');
const videoHub = require('./videoHub.js');
const notificationService = require('./notificationService.js');
const scenarioService = require('./scenarioService.js');
const automationService = require('./automationService.js');
const regulatorService = require('./regulatorService.js');
const modeService = require('./modeService.js');
const cameraAlertService = require('./cameraAlertService.js');
const paramTitleService = require('./paramTitleService.js');
const telegramMenuService = require('./telegramMenuService.js');
const deviceCatalog = require('./deviceCatalog.js');
const { createNotificationStore } = require('./notificationStore.js');
const { createScenarioStore, validateSettings } = require('./scenarioStore.js');
const { validateSettings: validateRegulatorSettings } = require('./regulatorStore.js');
const regulatorStore = require('./regulatorStore.js').createRegulatorStore();

const notificationStore = createNotificationStore();
const scenarioStore = createScenarioStore();

const { writeFileSafely, readFileSafely, markDirty } = require('./configStore');

// ── Утилиты ─────────────────────────────────────────────────────────────
function getClientIP(clientId) {
  try {
    const conn = wsManager.VUE_connections?.get?.(clientId);
    return conn?.meta?.remoteAddress?.split(':')[0] || 'unknown';
  } catch {
    return 'unknown';
  }
}

function getValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

// ── Вспомогательные функции конфигов ────────────────────────────────────
async function addConfigItem(dID, configName, room, param, item) {
  const { data, filePath } = await readFileSafely(dID, configName);
  if (!data[room])        data[room] = {};
  if (!data[room][param]) data[room][param] = [];
  data[room][param].push({ ...item });
  return { data, filePath };
}

async function deleteConfigItems(dID, configName, room, param, Ids) {
  const { data, filePath } = await readFileSafely(dID, configName);
  if (!data[room])        throw new Error(`Комната ${room} не найдена`);
  if (!data[room][param]) throw new Error(`Параметр ${param} не найден в комнате ${room}`);

  const current      = data[room][param];
  const filtered     = current.filter(item => !(item.id !== undefined && Ids.includes(item.id)));
  const removedCount = current.length - filtered.length;

  if (removedCount > 0) {
    data[room][param] = filtered;
    if (filtered.length === 0) {
      delete data[room][param];
      if (Object.keys(data[room]).length === 0) delete data[room];
    }
  }
  return { data, filePath, removedCount };
}

async function updateConfigItem(dID, configName, room, param, { id, value_name, value, updated, value_type }) {
  const { data, filePath } = await readFileSafely(dID, configName);
  if (!data[room]?.[param]) throw new Error(`Параметр ${param} отсутствует в комнате ${room}`);

  const index = data[room][param].findIndex(s => s.id === id);
  if (index === -1) throw new Error(`Элемент с ID ${id} не найден`);

  data[room][param][index][value_name] = value;
  data[room][param][index].updatedAt   = updated;
  if (value_type !== undefined) data[room][param][index].value_type = value_type;
  return { data, filePath };
}

function buildFileResponse(data, filePath, responseType, responseRequest) {
  return {
    fileUpdateNeeded: true,
    filePath,
    dataToWrite: JSON.stringify(data, null, 2),
    responseType,
    responseRequest,
    responsePayload: data,
  };
}

// ── NodeRED → сервер (без auth, доверенный канал) ───────────────────────
async function handlePostNodeRED(clientId, message) {
  const { name, request, payload = {} } = message;

  const room       = getValue(payload?.room);
  const item_name  = getValue(payload?.item_name);
  const item_value = getValue(payload?.item_value);
  const item_type  = getValue(payload?.item_type);
  const title      = getValue(payload?.title);
  const group      = getValue(payload?.group);

  if (!room || !item_name || item_value === undefined) {
    throw new Error(`Missing required fields: room=${room}, item_name=${item_name}, item_value=${item_value}`);
  }

  const { data, filePath } = await readFileSafely(name, 'config');

  if (!data[room]) {
    data[room] = {
      id: Object.keys(data).filter(k => k.startsWith('room')).length,
      title: title || `Комната-${room}`,
      group: group || '',
    };
  }
  if (!data[room][request]) {
    data[room][request] = {};
    logger.logInfoMessage(`[messageHandlers] - handlePostNodeRED - новый объект ${request} в ${room}`);
  }
  data[room][request][item_name] = {
    value: item_value,
    type: item_type,
    lastUpdate: new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }),
  };

  // Значение уже в кэше (его видят все читатели); на диск — отложенной записью раз в CONFIG_FLUSH_SEC
  markDirty(filePath);
  logger.logDevMessage(`[messageHandlers] - handlePostNodeRED - обновлено ${filePath}`);
  return 'ok';
}

// ── Auth (login/resume/logout/refresh/changePassword) ───────────────────
const handleAuth = async (clientId, data) => {
  const request = data?.request;
  const payload = data?.payload || {};
  const name    = data?.name || payload.username || 'unknown';

  const sendErr = (req, code, message) =>
    wsManager.sendToConnection('VUE_connections', clientId, 'error', req, name, { code, message });

  const sendOk = (req, extra) =>
    wsManager.sendToConnection('VUE_connections', clientId, 'response', req, name, extra);

  try {
    switch (request) {
      case 'login': {
        const { username, password } = payload;
        const ip = getClientIP(clientId);
        const result = await auth.loginUser(clientId, username, password, ip);
        if (result.error) return sendErr('loginError', result.code || 'AUTH_ERROR', result.error);

        wsManager.updateConnection('VUE_connections', clientId, Date.now(), result.dID);
        sendOk('loginSuccess', {
          token: result.token,
          username: result.username,
          userlevel: result.userlevel,
          dID: result.dID,
          mustChangePassword: result.mustChangePassword,
          profile: result.profile,
          service: serviceConfig.clientInfo(), // демо-период и ТО
        });
        break;
      }

      case 'resume': {
        const { token } = payload;
        const result = await auth.resumeSession(clientId, token);
        if (result.error) return sendErr('resumeError', result.code || 'RESUME_ERROR', result.error);

        wsManager.updateConnection('VUE_connections', clientId, Date.now(), result.dID);
        sendOk('loginSuccess', {
          token: result.token,
          username: result.username,
          userlevel: result.userlevel,
          dID: result.dID,
          mustChangePassword: result.mustChangePassword,
          profile: result.profile,
          service: serviceConfig.clientInfo(), // демо-период и ТО
        });
        break;
      }

      case 'logout':
        auth.logout(clientId);
        sendOk('logoutSuccess', {});
        break;

      case 'refresh': {
        const result = await auth.refresh(clientId);
        if (result.error) return sendErr('refreshError', result.code || 'REFRESH_ERROR', result.error);
        sendOk('refreshSuccess', { token: result.token });
        break;
      }

      case 'changePassword': {
        const { oldPassword, newPassword } = payload;
        const result = await auth.changeOwnPassword(clientId, oldPassword, newPassword);
        if (result.error) return sendErr('changePasswordError', result.code || 'CHANGE_ERROR', result.error);
        sendOk('changePasswordSuccess', { token: result.token, message: result.message });
        break;
      }

      case 'resetOwnPassword': {
        const result = await auth.resetOwnPassword(clientId);
        if (result.error) return sendErr('resetOwnPasswordError', result.code || 'RESET_ERROR', result.error);
        sendOk('resetOwnPasswordSuccess', { message: result.message });
        // Ответ ушёл — завершаем все сессии пользователя, включая эту
        auth.invalidateUserSessions(result.username);
        break;
      }

      case 'profile': {
        const profile = await auth.getProfile(clientId);
        if (!profile) return sendErr('profileError', 'NO_USER', 'Пользователь не найден');
        sendOk('profile', { profile });
        break;
      }

      case 'updateProfile': {
        try {
          const s = auth.getSession(clientId);
          const { email, displayName, notify } = payload;
          const profile = await userStore.updateOwnProfile(s.username, { email, displayName, notify });
          sendOk('updateProfileSuccess', { profile });
        } catch (e) {
          return sendErr('updateProfileError', e.code || 'PROFILE_ERROR', e.message);
        }
        break;
      }

      case 'telegramLinkCode': {
        const tg = telegramService.get();
        if (!tg) return sendErr('telegramLinkError', 'TELEGRAM_DISABLED', 'Telegram не включён на сервере');
        const s = auth.getSession(clientId);
        sendOk('telegramLinkCode', tg.createLinkCode(s.username));
        break;
      }

      case 'telegramUnlink': {
        try {
          const s = auth.getSession(clientId);
          const profile = await userStore.clearTelegram(s.username);
          sendOk('telegramUnlinkSuccess', { profile });
        } catch (e) {
          return sendErr('telegramUnlinkError', e.code || 'UNLINK_ERROR', e.message);
        }
        break;
      }

      default:
        logger.logDevMessage(`[messageHandlers] - handleAuth - неизвестный request: ${request}`);
    }
  } catch (error) {
    logger.logErrorMessage(`[messageHandlers] - handleAuth - unhandled: ${error.message}`);
    sendErr('authError', 'UNHANDLED_ERROR', 'Внутренняя ошибка авторизации');
  }
};

// ── GET ─────────────────────────────────────────────────────────────────
const handleGet = async (clientId, data) => {
  const dID = data.name;

  const sendError = (request, message, extra = {}) =>
    wsManager.sendToConnection('VUE_connections', clientId, 'error', request, dID, { message, ...extra });

  const sendResponse = (request, payload) =>
    wsManager.sendToConnection('VUE_connections', clientId, 'response', request, dID, payload);

  async function sendNotificationData({ items = true, status = true } = {}) {
    if (items) {
      const list = await notificationStore.list(dID);
      if (list) sendResponse('notification', list);
    }
    if (status) {
      const st = await notificationStore.readStatus(dID);
      if (st) sendResponse('notificationStatus', st);
    }
  }

  try {
    switch (data?.request) {
      case 'config': {
        const configData = await readFileSafely(dID, 'config');
        sendResponse('config', configData.data);
        // Вместе с общей конфигурацией — всё, что нужно клиенту для работы:
        // конфигурация уведомлений и их статусы, если они есть (нет файла — нет ответа)
        await sendNotificationData();
        break;
      }
      case 'notification': {
        await sendNotificationData({ status: false });
        break;
      }
      case 'notificationStatus': {
        await sendNotificationData({ items: false });
        break;
      }
      case 'notificationSnapshot': {
        const { id, cameraId } = data.payload || {};
        const snap = await notificationService.get().getSnapshot(dID, id, cameraId);
        if (!snap) return sendError('notificationSnapshotError', 'Кадр недоступен', { code: 'NO_SNAPSHOT', id, cameraId });
        sendResponse('notificationSnapshot', snap);
        break;
      }
      // Сценарии (docs/scenarios.md): файла нет — пустой набор с настройками по умолчанию
      case 'scenarios': {
        const data = await scenarioStore.read(dID);
        sendResponse('scenarios', data || { settings: validateSettings({}), scenarios: {} });
        break;
      }
      // Регуляторы (docs/regulators.md): файла нет — пустой набор с настройками по умолчанию
      case 'regulators': {
        const data = await regulatorStore.read(dID);
        sendResponse('regulators', data || { settings: validateRegulatorSettings({}), regulators: {} });
        break;
      }
      // Состояние автоматики (automationService.js): сценарии, регуляторы, захваты точек, журнал
      case 'scenariosState': {
        await automationService.get().ensure(dID).catch(() => null);
        sendResponse('scenariosState', automationService.get().snapshot(dID));
        break;
      }
      // Режимы работы (docs/modes.md): файла нет — создаётся с «Все дома»
      case 'modes': {
        sendResponse('modes', await modeService.get().getState(dID));
        break;
      }
      case 'schedules': {
        const schedulesData = await readFileSafely(dID, 'schedules');
        sendResponse('schedules', schedulesData.data);
        break;
      }
      case 'statistics': {
        const statisticsData = await readFileSafely(dID, 'statistics');
        sendResponse('statistics', statisticsData.data);
        break;
      }
      case 'devices': {
        // Описание устройств от Node-RED и точки config-файла, которых в нём нет
        sendResponse('devices', await deviceCatalog.get().getForApp(dID));
        break;
      }
      case 'devicesScan': {
        // Последний результат поиска новых устройств (или null)
        sendResponse('devicesScan', deviceCatalog.get().getScan(dID));
        break;
      }
      case 'devicesIr': {
        // Последний известный список ИК-кодов (или null); свежий — post/devicesIr { action: 'list' }
        sendResponse('devicesIr', deviceCatalog.get().getIr(dID));
        break;
      }
      case 'messages': {
        const session = auth.getSession(clientId);
        sendResponse('messages', { items: notifyService.getRecent(session.dID, session.level) });
        break;
      }
      case 'videoSnapshot': {
        // payload.cameraId — какая камера; без него — первая доступная (прежний формат)
        const snapshot = videoHub.getLastSnapshot(auth.getSession(clientId), data.payload?.cameraId);
        if (!snapshot) return sendError('videoSnapshotError', 'Снимок недоступен', { code: 'NO_SNAPSHOT' });
        sendResponse('videoSnapshot', snapshot);
        break;
      }
      // Что делать при движении в кадре — настройки видимых сессии камер (docs/camera-alerts.md)
      case 'cameraAlerts': {
        sendResponse('cameraAlerts', await cameraAlertService.get().getForSession(auth.getSession(clientId)));
        break;
      }
      // Свои названия параметров (docs/param-titles.md)
      case 'paramTitles': {
        sendResponse('paramTitles', { items: await paramTitleService.get().list(dID) });
        break;
      }
      // Что видно в меню Telegram-бота (docs/telegram.md, «Меню /info»)
      case 'telegramMenu': {
        sendResponse('telegramMenu', await telegramMenuService.get().get(dID));
        break;
      }
      case 'videoCameras': {
        sendResponse('videoCameras', { cameras: videoHub.listCameras(auth.getSession(clientId)) });
        break;
      }
      case 'videoStatus': {
        sendResponse('videoStatus', videoHub.getStats());
        break;
      }
      default:
        break;
    }
  } catch (error) {
    logger.logErrorMessage(`[messageHandlers] - handleGet(${data?.request}): ${error.message}`);
    sendError(`${data?.request}Error`, error.message, { code: error.code || 'config_read_error' });
  }
};

// ── POST ────────────────────────────────────────────────────────────────
const handlePost = async (clientId, data) => {
  logger.logDevMessage(`[messageHandlers] - handlePost - request: ${data.request}`);

  const dID    = data.name;
  const pay    = data.payload || {};
  const actor  = auth.getSession(clientId);
  const room   = pay.room;
  const key    = pay.key;
  const param  = pay.param;
  const value  = pay.value;
  const value_name = pay.value_name;
  const id     = pay.id;
  const value_type = pay.value_type;
  const updated = pay.updated;
  const item_name = pay.item_name;

  let fileUpdateNeeded = false;
  let filePath         = '';
  let dataToWrite      = null;
  let responseType     = '';
  let responseRequest  = '';
  let responsePayload  = null;

  // Первая ошибка запоминается: handlePost возвращает { ok, error } — по нему commandGateway
  // сообщает результат тем, у кого нет WebSocket-соединения (Telegram-бот)
  let failure = null;
  const sendError = (request, message, extra = {}) => {
    if (!failure) failure = { request, message, code: extra.code };
    return wsManager.sendToConnection('VUE_connections', clientId, 'error', request, dID, { message, ...extra });
  };

  const sendResponse = (request, payload) =>
    wsManager.sendToConnection('VUE_connections', clientId, 'response', request, dID, payload);

  // Управление пользователями: администратор объекта (уровень 3) — только пользователи своего dID
  // и не выше уровня 3; администратор системы (уровень 4) — любые
  const isSuper = (actor?.level || 0) >= cfg.SUPER_LEVEL;
  const denied = (message) => Object.assign(new Error(message), { code: 'FOREIGN_USER' });
  const assertLevelAllowed = (level) => {
    if (level !== undefined && Number(level) >= cfg.SUPER_LEVEL && !isSuper) {
      throw Object.assign(new Error('Уровень 4 назначает только администратор системы'), { code: 'LEVEL_TOO_HIGH' });
    }
  };
  const assertCanManage = async (username) => {
    if (isSuper) return;
    const target = await userStore.findUser(username);
    if (!target) throw Object.assign(new Error('Пользователь не найден'), { code: 'NO_USER' });
    if (!actor || target.dID !== actor.dID) throw denied('Пользователь другого объекта');
    if (target.permissionLevel >= cfg.SUPER_LEVEL) throw denied('Администратора системы меняет только администратор системы');
  };

  switch (data?.request) {
    // ── Пользователи ────────────────────────────────────────────────────
    case 'createUser': {
      try {
        const {
          username, password, permissionLevel,
          email, displayName, notify, mustChangePassword,
        } = pay;
        if (!username || !password || !permissionLevel) throw new Error('Отсутствуют обязательные поля');
        assertLevelAllowed(permissionLevel);
        // Администратор объекта создаёт пользователей только в своём объекте
        let dataSource = pay.dataSource;
        if (!isSuper) {
          if (dataSource && dataSource !== actor?.dID) throw denied('Создавать пользователей можно только в своём объекте');
          dataSource = actor?.dID;
          if (!dataSource) throw denied('Нет объекта администратора');
        }
        const res = await userStore.registerUser(
          username, password, permissionLevel, dataSource, dataSource,
          { email, displayName, notify, mustChangePassword: mustChangePassword === true }
        );
        sendResponse('createUserSuccess', { user: res.user, userCreated: res.userCreated });
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - createUser: ${e.message}`);
        sendError('createUserError', e.message, { code: e.code || 'CREATE_USER_ERROR' });
      }
      break;
    }

    case 'linkUserToDataSource': {
      try {
        const { userId, dataSourceId } = pay;
        if (!isSuper) throw denied('Переносить пользователей между объектами может только администратор системы');
        const res = await userStore.linkUserToDataSource(userId, dataSourceId);
        if (res.revoked) auth.invalidateUserSessions(res.user.username);
        sendResponse('linkUserToDataSourceSuccess', { user: res.user });
      } catch (e) {
        sendError('linkUserToDataSourceError', e.message, { code: e.code || 'LINK_ERROR' });
      }
      break;
    }

    case 'userConfigRequest': {
      try {
        let users = await userStore.listUsers();
        let datasources = await userStore.listDataSources();
        if (!isSuper) {
          users = users.filter((u) => u.dID === actor?.dID);
          datasources = datasources.filter((d) => d.did === actor?.dID);
        }
        sendResponse('userConfig', { users, datasources });
      } catch (e) {
        sendError('userConfigError', e.message, { code: e.code || 'USER_CONFIG_ERROR' });
      }
      break;
    }

    case 'userConfigEdit': {
      try {
        const { username, patch } = pay;
        if (!username || !patch || typeof patch !== 'object') throw new Error('Отсутствуют username/patch');
        const isSelf = actor && String(actor.username).toLowerCase() === String(username).toLowerCase();
        const lowersSelf = patch.disabled === true ||
          (patch.permissionLevel !== undefined && Number(patch.permissionLevel) !== actor?.level);
        if (isSelf && lowersSelf) {
          const err = new Error('Нельзя менять собственный уровень или блокировать себя');
          err.code = 'SELF_EDIT';
          throw err;
        }
        assertLevelAllowed(patch.permissionLevel);
        await assertCanManage(username);
        const res = await userStore.updateUser(username, patch);
        if (res.revoked) auth.invalidateUserSessions(username);
        sendResponse('userConfigEditSuccess', { user: res.user, revoked: res.revoked });
      } catch (e) {
        sendError('userConfigEditError', e.message, { code: e.code || 'USER_EDIT_ERROR' });
      }
      break;
    }

    case 'resetUserPassword': {
      try {
        // newPassword — новый пароль по умолчанию; без него — сброс к уже заданному паролю по умолчанию
        const { username, newPassword } = pay;
        if (!username) throw new Error('Отсутствует username');
        await assertCanManage(username);
        const user = newPassword
          ? await userStore.setPassword(username, newPassword, { mustChange: true })
          : await userStore.resetPassword(username);
        auth.invalidateUserSessions(username);
        sendResponse('resetUserPasswordSuccess', { user });
      } catch (e) {
        sendError('resetUserPasswordError', e.message, { code: e.code || 'RESET_PASSWORD_ERROR' });
      }
      break;
    }

    case 'deleteUser': {
      try {
        const { username } = pay;
        if (!username) throw new Error('Отсутствует username');
        if (actor && String(actor.username).toLowerCase() === String(username).toLowerCase()) {
          const err = new Error('Нельзя удалить собственную учётную запись');
          err.code = 'SELF_DELETE';
          throw err;
        }
        await assertCanManage(username);
        const res = await userStore.deleteUser(username);
        auth.invalidateUserSessions(username);
        sendResponse('deleteUserSuccess', res);
      } catch (e) {
        sendError('deleteUserError', e.message, { code: e.code || 'DELETE_USER_ERROR' });
      }
      break;
    }

    case 'wsConnect':
      break;

    // ── Видео: подписка на кадры камер ──────────────────────────────────
    case 'videoSubscribe': {
      const accepted = videoHub.subscribe(clientId, actor, { cameras: pay.cameras, full: pay.full });
      sendResponse('videoSubscribeSuccess', accepted);
      break;
    }

    // ── Setpoints / System ──────────────────────────────────────────────
    case 'setpoints': {
      try {
        const setpointKey = pay.setKey || ('s' + key);
        const { data: cfgData, filePath: cfgPath } = await readFileSafely(dID, 'config');

        // if (cfgData[room]?.setpoints) {
        //   cfgData[room].setpoints[setpointKey] = {
        //     value,
        //     type: (typeof value === 'boolean') ? 'bool' : 'num',
        //     lastUpdate: new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }),
        //   };
        // }
        if (cfgData[room]?.setpoints) {
          cfgData[room].setpoints[setpointKey] = {
            ...cfgData[room].setpoints[setpointKey],   // сохранить limits/type/прочее
            value,
            type: (typeof value === 'boolean') ? 'bool' : 'num',
            lastUpdate: new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }),
          };
        }

        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'config'));
      } catch (error) {
        sendError('setpointError', error.message);
      }
      break;
    }

    case 'system': {
      try {
        const { data: cfgData, filePath: cfgPath } = await readFileSafely(dID, 'config');
        if (cfgData[room]?.system) {
          cfgData[room].system[item_name] = {
            value,
            type: value_type ?? cfgData[room].system[item_name]?.type ?? 'xStatus',
            lastUpdate: new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }),
          };
        }
        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'config'));
      } catch (error) {
        sendError('systemWriteError', error.message);
      }
      break;
    }

    // ── Schedules ───────────────────────────────────────────────────────
    case 'addschedules': {
      try {
        const { data: cfgData, filePath: cfgPath } =
          await addConfigItem(dID, 'schedules', room, param, pay.configData);
        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'schedules'));
      } catch (e) { sendError('addScheduleError', e.message); }
      break;
    }

    case 'delschedules': {
      try {
        const { Ids } = pay;
        if (!room || !param || !Array.isArray(Ids)) throw new Error('Отсутствуют room/param/Ids');
        const { data: cfgData, filePath: cfgPath, removedCount } =
          await deleteConfigItems(dID, 'schedules', room, param, Ids);
        if (removedCount === 0) {
          sendResponse('delScheduleNoMatch', { message: 'Не найдено', room, param, Ids, removedCount: 0 });
          break;
        }
        sendResponse('delScheduleSuccess', { message: `Удалено ${removedCount}`, room, param, Ids, removedCount });
        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'schedules'));
      } catch (e) { sendError('delScheduleError', e.message, { code: 'DEL_SCHEDULE_ERROR' }); }
      break;
    }

    case 'updateschedules': {
      try {
        const { data: cfgData, filePath: cfgPath } =
          await updateConfigItem(dID, 'schedules', room, param, { id, value_name, value, updated, value_type });
        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'schedules'));
      } catch (e) { sendError('updateScheduleError', e.message); }
      break;
    }

    // ── Уведомления: create / edit / delete (docs/notifications.md) ──────
    case 'notification': {
      try {
        const action = pay.action;
        const result = await notificationService.get().applyChange(dID, action, pay.configData || {}, actor);
        // Конфигурацию всем клиентам dID (и автору) уже разослала служба; автору — подтверждение
        sendResponse('notificationSuccess', { action, id: result.id });
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - notification(${pay.action}): ${e.message}`);
        sendError('notificationError', e.message, { code: e.code || 'NOTIFICATION_ERROR', action: pay.action });
      }
      break;
    }

    // ── Statistics ──────────────────────────────────────────────────────
    // ── Сценарии: create / edit / delete / enable / settings (docs/scenarios.md) ──
    case 'devicesEdit': {
      try {
        const result = await deviceCatalog.get().edit(dID, pay, actor);
        // Новое описание придёт отдельно (response/devices), когда Node-RED перечитает файл
        sendResponse('devicesEditSuccess', result);
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - devicesEdit(${pay.action}): ${e.code || ''} ${e.message}`);
        sendError('devicesEditError', e.message, { code: e.code || 'DEVICES_EDIT_ERROR', action: pay.action, warnings: e.warnings || [] });
      }
      break;
    }

    case 'devicesScan': {
      try {
        // Ход и итог поиска приходят отдельно: response/devicesScan
        sendResponse('devicesScanSuccess', deviceCatalog.get().scan(dID, pay, actor));
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - devicesScan(${pay.action}): ${e.code || ''} ${e.message}`);
        sendError('devicesScanError', e.message, { code: e.code || 'DEVICES_SCAN_ERROR', action: pay.action });
      }
      break;
    }

    case 'devicesIr': {
      try {
        // Ход обучения и список кодов приходят отдельно: response/devicesIr
        sendResponse('devicesIrSuccess', deviceCatalog.get().ir(dID, pay, actor));
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - devicesIr(${pay.action}): ${e.code || ''} ${e.message}`);
        sendError('devicesIrError', e.message, { code: e.code || 'DEVICES_IR_ERROR', action: pay.action });
      }
      break;
    }

    case 'scenarios': {
      try {
        const action = pay.action;
        const result = await scenarioService.get().applyChange(dID, action, pay.configData || {}, actor);
        // Набор сценариев всем клиентам dID (и автору) уже разослала служба; автору — подтверждение
        sendResponse('scenariosSuccess', { action, id: result.id, delivered: result.delivered });
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - scenarios(${pay.action}): ${e.message}`);
        sendError('scenariosError', e.message, { code: e.code || 'SCENARIO_ERROR', action: pay.action });
      }
      break;
    }

    // Регуляторы: create / edit / delete / enable / settings (docs/regulators.md)
    case 'regulators': {
      try {
        const action = pay.action;
        const result = await regulatorService.get().applyChange(dID, action, pay.configData || {}, actor);
        sendResponse('regulatorsSuccess', { action, id: result.id });
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - regulators(${pay.action}): ${e.message}`);
        sendError('regulatorsError', e.message, { code: e.code || 'REGULATOR_ERROR', action: pay.action });
      }
      break;
    }

    // Настройки камеры при движении: { cameraId, settings }; всем клиентам объекта рассылает служба
    case 'cameraAlerts': {
      try {
        const result = await cameraAlertService.get().change(auth.getSession(clientId), pay, actor);
        sendResponse('cameraAlertsSuccess', result);
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - cameraAlerts: ${e.message}`);
        sendError('cameraAlertsError', e.message, { code: e.code || 'CAMERA_ALERT_ERROR', cameraId: pay.cameraId });
      }
      break;
    }

    // Своё название параметра: { room, section, item, title } ('' — стандартное)
    case 'paramTitles': {
      try {
        sendResponse('paramTitlesSuccess', await paramTitleService.get().change(dID, pay, actor));
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - paramTitles: ${e.message}`);
        sendError('paramTitlesError', e.message, { code: e.code || 'TITLE_ERROR' });
      }
      break;
    }

    // Видимость меню Telegram-бота: { hidden: { rooms, groups, items, cameras } } — весь список
    case 'telegramMenu': {
      try {
        sendResponse('telegramMenuSuccess', await telegramMenuService.get().change(dID, pay, actor));
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - telegramMenu: ${e.message}`);
        sendError('telegramMenuError', e.message, { code: e.code || 'MENU_ERROR' });
      }
      break;
    }

    // Режимы: { mode, on } — включить / выключить (пара выключается сама) или { active: [...] }
    case 'modes': {
      try {
        const request = pay.mode !== undefined ? { mode: pay.mode, on: pay.on } : { active: pay.active };
        const result = await modeService.get().change(dID, request, actor, 'app');
        // Режимы всем клиентам dID (и автору) уже разослала служба; автору — подтверждение
        sendResponse('modesSuccess', { changed: result.changed, active: result.state.active, delivered: result.delivered });
      } catch (e) {
        logger.logErrorMessage(`[messageHandlers] - modes: ${e.message}`);
        sendError('modesError', e.message, { code: e.code || 'MODE_ERROR' });
      }
      break;
    }

    case 'addstatistics': {
      try {
        const { room: r, param: p, configData } = pay;
        if (!r || !p || !configData) throw new Error('Отсутствуют room/param/configData');
        const { data: cfgData, filePath: cfgPath } = await addConfigItem(dID, 'statistics', r, p, configData);
        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'statistics'));
      } catch (e) { sendError('addStatisticsError', e.message); }
      break;
    }

    case 'delstatistics': {
      try {
        const { Ids } = pay;
        if (!room || !param || !Array.isArray(Ids)) throw new Error('Отсутствуют room/param/Ids');
        const { data: cfgData, filePath: cfgPath, removedCount } =
          await deleteConfigItems(dID, 'statistics', room, param, Ids);
        if (removedCount === 0) {
          sendResponse('delStatisticsNoMatch', { message: 'Не найдено', room, param, Ids, removedCount: 0 });
          break;
        }
        sendResponse('delStatisticsSuccess', { message: `Удалено ${removedCount}`, room, param, Ids, removedCount });
        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'statistics'));
      } catch (e) { sendError('delStatisticsError', e.message, { code: 'DEL_STATISTIC_ERROR' }); }
      break;
    }

    case 'updatestatistics': {
      try {
        const { data: cfgData, filePath: cfgPath } =
          await updateConfigItem(dID, 'statistics', room, param, { id, value_name, value, updated });
        ({ fileUpdateNeeded, filePath, dataToWrite, responseType, responseRequest, responsePayload }
          = buildFileResponse(cfgData, cfgPath, 'response', 'statistics'));
      } catch (e) { sendError('updateStatisticsError', e.message); }
      break;
    }

    case 'sensors':
      break;

    default:
      break;
  }

  // ── Централизованная запись и ответ ────────────────────────────────────
  if (fileUpdateNeeded && filePath && dataToWrite) {
    try {
      await writeFileSafely(filePath, dataToWrite);
      logger.logDevMessage(`[messageHandlers] - файл ${filePath} обновлён`);
      if (responseType && responseRequest && responsePayload) {
        sendResponse(responseRequest, responsePayload);
      }
    } catch (err) {
      logger.logErrorMessage(`[messageHandlers] - запись ${filePath}: ${err.message}`);
      sendError('fileWriteError', `Не удалось сохранить: ${err.message}`);
    }
  }
  return failure ? { ok: false, error: failure.message, code: failure.code || failure.request } : { ok: true };
};

module.exports = {
  handlePostNodeRED,
  handleAuth,
  handleGet,
  handlePost,
};