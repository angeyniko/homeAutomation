// build.js — сборка flows.json из кода функций functions/*.js.
//
//   node build.js          — записать flows.json
//   node build.js --check  — проверить, что flows.json собран из текущих функций
//
// Код функций хранится отдельными файлами: его проверяют тесты (tests/noderedFlows.test.js),
// а изменения видны в истории. Строка «// @include <имя>» заменяется содержимым functions/<имя>.js
// (_common — общие помощники, _scenario — разбор и вычисление сценариев).
// Идентификаторы узлов постоянные (хеш имени): повторный импорт заменяет узлы, а не дублирует.
// flows.json правится только через этот сборщик.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FN_DIR = path.join(__dirname, 'functions');
const OUT = path.join(__dirname, 'flows.json');

// Версия выпуска (appVersion; одна для клиента, сервера и Node-RED — scripts/version.js).
// В коде функций «@@APP_VERSION@@» заменяется ею: Node-RED сообщает версию серверу в init_ws.
const APP_VERSION = require('./package.json').appVersion;

const id = (name) => crypto.createHash('sha1').update(`smarthome-nr:${name}`).digest('hex').slice(0, 16);

function loadFunction(file) {
  return fs.readFileSync(path.join(FN_DIR, `${file}.js`), 'utf8')
    .replace(/^\/\/ @include (_[a-z]+)$/gm, (_, inc) => fs.readFileSync(path.join(FN_DIR, `${inc}.js`), 'utf8').trim())
    .replace(/@@APP_VERSION@@/g, APP_VERSION)
    .trim() + '\n';
}

function build() {
  const nodes = [];
  const add = (n) => { nodes.push(n); return n; };

  // ── Конфигурационные узлы (общие для вкладок) ─────────────────────────
  const WS = id('cfg:ws');
  const BROKER = id('cfg:mqtt');
  add({
    id: WS, type: 'websocket-client', path: 'ws://127.0.0.1:9200/?id=nodered',
    tls: '', wholemsg: 'false', hb: '30', subprotocol: '', headers: [],
  });
  add({
    // Адрес и логин — из окружения (NR_MQTT_*), командой connect от «Подключение к MQTT»
    id: BROKER, type: 'mqtt-broker', name: 'MQTT брокер', broker: '127.0.0.1', port: '1883',
    clientid: '', autoConnect: false, usetls: false, protocolVersion: '4', keepalive: '60',
    cleansession: true, autoUnsubscribe: true,
    birthTopic: '', birthQos: '0', birthRetain: 'false', birthPayload: '', birthMsg: {},
    closeTopic: '', closeQos: '0', closeRetain: 'false', closePayload: '', closeMsg: {},
    willTopic: '', willQos: '0', willRetain: 'false', willPayload: '', willMsg: {},
    userProps: '', sessionExpiry: '',
  });

  // ── Узлы ──────────────────────────────────────────────────────────────
  const tab = (key, label, info) => add({ id: id(`tab:${key}`), type: 'tab', label, disabled: false, info }).id;
  const ref = (z, name) => id(`${z}:${name}`);
  const base = (z, name, type, x, y) => ({ id: ref(z, name), type, z, name, x, y });

  const comment = (z, name, info, x, y) => add({ ...base(z, name, 'comment', x, y), info, wires: [] });
  const fn = (z, name, file, outputs, x, y, wires) => add({
    ...base(z, name, 'function', x, y), func: loadFunction(file), outputs,
    timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], wires,
  });
  const inject = (z, name, { once = false, delay = '0.5', repeat = '', topic = '' }, x, y, wires) => add({
    ...base(z, name, 'inject', x, y),
    props: [{ p: 'payload' }, { p: 'topic', vt: 'str' }],
    repeat, crontab: '', once, onceDelay: delay, topic, payload: '', payloadType: 'date', wires,
  });
  const debug = (z, name, x, y, { active = true, full = false } = {}) => add({
    ...base(z, name, 'debug', x, y), active, tosidebar: true, console: false, tostatus: false,
    complete: full ? 'true' : 'payload', targetType: full ? 'full' : 'msg', statusVal: '', statusType: 'auto', wires: [],
  });
  const catchAll = (z, x, y, wires, uncaught = false) => add({ ...base(z, 'Ошибки вкладки', 'catch', x, y), scope: null, uncaught, wires });
  const linkIn = (z, name, x, y, wires) => add({ ...base(z, name, 'link in', x, y), links: [], wires });
  const linkOut = (z, name, x, y) => add({ ...base(z, name, 'link out', x, y), mode: 'link', links: [], wires: [] });
  const connect = (outNode, ...inNodes) => {
    for (const inNode of inNodes) {
      outNode.links.push(inNode.id);
      inNode.links.push(outNode.id);
    }
  };

  // ── Вкладка 1. Инициализация ──────────────────────────────────────────
  const t1 = tab('init', '1. Инициализация',
    `Чтение конфигурации устройств (devices.json) в global "nr". Подробно — README.md. Версия потоков ${APP_VERSION}.`);
  comment(t1, 'Инициализация устройств',
    'Файл: env NR_DEVICES_FILE, по умолчанию /home/webApp/nodered/devices.json.\n' +
    'Читается при старте и по кнопке. Результат — global "nr", сводка уходит в «Устройства» и «Коммуникации».\n' +
    'Удачно разобранный файл сохраняется рабочей копией (devices.last-good.json): если devices.json испорчен\n' +
    'или удалён, Node-RED стартует по ней. Описание устройств уходит на сервер вместе с init_ws.\n' +
    'Ошибки файла — в панели отладки и в статусе узла «Разбор конфигурации».', 170, 40);
  const n1 = {};
  n1.start = inject(t1, 'Старт / перечитать', { once: true, delay: '0.5' }, 150, 100, [[ref(t1, 'Путь к файлу')]]);
  fn(t1, 'Путь к файлу', 'initFile', 1, 350, 100, [[ref(t1, 'Чтение devices.json')]]);
  add({
    ...base(t1, 'Чтение devices.json', 'file in', 560, 100),
    filename: '', format: 'utf8', chunk: false, sendError: false, encoding: 'utf8', allProps: false,
    wires: [[ref(t1, 'Разбор конфигурации')]],
  });
  fn(t1, 'Разбор конфигурации', 'initParse', 3, 790, 100, [
    [ref(t1, 'Новая конфигурация'), ref(t1, 'Сводка')], [ref(t1, 'Запись рабочей копии')], [ref(t1, 'Чтение рабочей копии')],
  ]);
  const cfgOut = linkOut(t1, 'Новая конфигурация', 995, 80);
  debug(t1, 'Сводка', 990, 130);
  // Рабочая копия: последний удачно разобранный devices.json — на случай испорченного или удалённого файла
  add({
    ...base(t1, 'Запись рабочей копии', 'file', 1010, 180), filename: '', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8', wires: [[]],
  });
  const lastGoodRead = add({
    ...base(t1, 'Чтение рабочей копии', 'file in', 560, 240),
    filename: '', format: 'utf8', chunk: false, sendError: false, encoding: 'utf8', allProps: false,
    wires: [[ref(t1, 'Разбор конфигурации')]],
  });
  add({
    ...base(t1, 'Файл не прочитан', 'catch', 150, 240),
    scope: [ref(t1, 'Чтение devices.json'), lastGoodRead.id], uncaught: false, wires: [[ref(t1, 'Нет файла устройств')]],
  });
  fn(t1, 'Нет файла устройств', 'initNoFile', 1, 350, 240, [[lastGoodRead.id]]);
  catchAll(t1, 140, 300, [[ref(t1, 'Ошибки')]], true); // «файла нет» ловит свой catch
  debug(t1, 'Ошибки', 330, 300, { full: true });

  // Редактор устройств в приложении: правка → резервная копия, запись devices.json, перечитывание
  const editIn1 = linkIn(t1, 'Правка из приложения', 135, 380, [[ref(t1, 'Правка устройств')]]);
  fn(t1, 'Правка устройств', 'cfgEdit', 3, 360, 380, [
    [ref(t1, 'Резервная копия')], [ref(t1, 'Запись devices.json')], [ref(t1, '→ В сервер')],
  ]);
  add({
    ...base(t1, 'Резервная копия', 'file', 600, 340), filename: '', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8', wires: [[]],
  });
  add({
    // После записи — перечитать файл: новая конфигурация и описание устройств для сервера
    ...base(t1, 'Запись devices.json', 'file', 600, 380), filename: '', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8', wires: [[ref(t1, 'Путь к файлу')]],
  });
  const toServer1 = linkOut(t1, '→ В сервер', 595, 420);

  // ── Вкладка 2. Устройства ─────────────────────────────────────────────
  const t2 = tab('devices', '2. Устройства',
    'Данные устройств → стандартный формат сервера; команды сервера → устройства; опрос и контроль связи.');
  comment(t2, 'Опрос устройств и нормализация',
    'MQTT → точки devices.json → post { room, item_name, item_value, item_type } на сервер.\n' +
    'Отправляется только изменение (deadband) и раз в republishSec.\n' +
    'Команды setpoints/system с сервера → set.topic устройства.', 190, 40);
  const toServer2 = linkOut(t2, '→ В сервер', 725, 160);
  const toMqtt2 = linkOut(t2, '→ В MQTT', 725, 220);
  const toNotify2 = linkOut(t2, '→ Оповещение', 725, 320);

  const mqttData = linkIn(t2, 'Данные MQTT', 135, 100, [[ref(t2, 'Нормализация'), ref(t2, 'ИК-коды')]]);
  const toScn2 = linkOut(t2, '→ Значения для сценариев', 725, 100);
  fn(t2, 'Нормализация', 'devNormalize', 2, 380, 100, [[toServer2.id], [toScn2.id]]);
  const cmdIn = linkIn(t2, 'Команды сервера', 135, 220, [[ref(t2, 'Команда → устройство')]]);
  fn(t2, 'Команда → устройство', 'devCommand', 2, 400, 220, [[toMqtt2.id], [toServer2.id]]);
  inject(t2, 'Таймер 5 с', { once: true, delay: '2', repeat: '5', topic: 'tick' }, 140, 290, [[ref(t2, 'Опрос и связь'), ref(t2, 'ИК-коды')]]);
  fn(t2, 'Опрос и связь', 'devTick', 4, 380, 290, [[toMqtt2.id], [toServer2.id], [toNotify2.id], [ref(t2, 'Команда → устройство')]]);
  const resendIn = linkIn(t2, 'Переотправить всё', 135, 380, [[ref(t2, 'Последние значения')]]);
  fn(t2, 'Последние значения', 'devResend', 1, 390, 380, [[toServer2.id]]);
  const cfgIn2 = linkIn(t2, 'Новая конфигурация', 135, 440, [[ref(t2, 'Сброс состояния'), ref(t2, 'Путь к ИК-кодам')]]);
  fn(t2, 'Сброс состояния', 'devReset', 0, 380, 440, []);
  inject(t2, 'Состояние', {}, 130, 500, [[ref(t2, 'Сводка по устройствам')]]);
  fn(t2, 'Сводка по устройствам', 'devDump', 1, 380, 500, [[ref(t2, 'Устройства')]]);
  debug(t2, 'Устройства', 600, 500);
  // ИК-коды: файл ir_codes.json (читается с каждой новой конфигурацией), обучение из приложения
  fn(t2, 'Путь к ИК-кодам', 'devIrFile', 1, 380, 620, [[ref(t2, 'Чтение ИК-кодов')]]);
  const irRead = add({
    ...base(t2, 'Чтение ИК-кодов', 'file in', 600, 620),
    filename: '', format: 'utf8', chunk: false, sendError: false, encoding: 'utf8', allProps: false,
    wires: [[ref(t2, 'ИК-коды')]],
  });
  add({ ...base(t2, 'Нет файла ИК-кодов', 'catch', 600, 680), scope: [irRead.id], uncaught: false, wires: [[ref(t2, 'ИК-коды')]] });
  const irCmdIn = linkIn(t2, 'ИК-команды', 135, 680, [[ref(t2, 'ИК-коды')]]);
  fn(t2, 'ИК-коды', 'devIr', 3, 840, 650, [[toMqtt2.id], [toServer2.id], [ref(t2, 'Запись ИК-кодов')]]);
  add({
    ...base(t2, 'Запись ИК-кодов', 'file', 1060, 650), filename: '', appendNewline: false, createDir: true,
    overwriteFile: 'true', encoding: 'utf8', wires: [[]],
  });
  catchAll(t2, 140, 560, [[ref(t2, 'Ошибки')]], true); // «файла кодов нет» ловит свой catch
  debug(t2, 'Ошибки', 330, 560, { full: true });

  // ── Вкладка 3. Коммуникации ───────────────────────────────────────────
  const t3 = tab('comm', '3. Коммуникации',
    'Подключения к серверу (WebSocket) и MQTT-брокеру, предобработка входящих, передача в другие вкладки.');
  comment(t3, 'Управление коммуникациями',
    'Сервер: ws://127.0.0.1:9200 (WSR_PORT_IN), после подключения — init/init_ws и переотправка значений.\n' +
    'MQTT: брокер — из переменных окружения NR_MQTT_HOST, NR_MQTT_PORT, NR_MQTT_USER, NR_MQTT_PASSWORD (узел «Подключение к MQTT»).\n' +
    'MQTT: подписки на топики из devices.json (динамические): при перечитывании файла и при каждом подключении «MQTT вход» к брокеру.\n' +
    'Все сообщения на сервер проходят «Проверка → сервер».\n' +
    'Своя логика: оповещение — в link in «Оповещение» ({ message, severity }).', 170, 40);
  const wsIn = add({ ...base(t3, 'WS сервер (вход)', 'websocket in', 140, 100), server: '', client: WS, wires: [[ref(t3, 'Разбор сообщений сервера')]] });
  fn(t3, 'Разбор сообщений сервера', 'comWsIn', 7, 390, 100, [
    [ref(t3, 'Команды сервера')], [ref(t3, 'Текст из Telegram (резерв)')], [ref(t3, 'Прочее с сервера')],
    [ref(t3, 'Сценарии с сервера')], [ref(t3, 'Правка устройств')], [ref(t3, 'Поиск устройств')], [ref(t3, 'ИК-коды')],
  ]);
  const irOut3 = linkOut(t3, 'ИК-коды', 900, 140);
  const scanCmdOut3 = linkOut(t3, 'Поиск устройств', 640, 140);
  const editOut3 = linkOut(t3, 'Правка устройств', 640, 20);
  const scnOut3 = linkOut(t3, 'Сценарии с сервера', 645, 180);
  const cmdOut = linkOut(t3, 'Команды сервера', 635, 60);
  debug(t3, 'Текст из Telegram (резерв)', 680, 100, { active: false });
  debug(t3, 'Прочее с сервера', 650, 140, { active: false });

  add({ ...base(t3, 'Связь с сервером', 'status', 140, 200), scope: [wsIn.id], wires: [[ref(t3, 'Подключение к серверу')]] });
  fn(t3, 'Подключение к серверу', 'comWsStatus', 2, 380, 200, [[ref(t3, 'Проверка → сервер')], [ref(t3, 'Переотправить всё')]]);
  const resendOut = linkOut(t3, 'Переотправить всё', 615, 240);

  const toServerIn = linkIn(t3, 'В сервер', 135, 300, [[ref(t3, 'Проверка → сервер')]]);
  const notifyIn = linkIn(t3, 'Оповещение', 135, 360, [[ref(t3, 'Оповещение → сервер')]]);
  fn(t3, 'Оповещение → сервер', 'comNotify', 1, 360, 360, [[ref(t3, 'Проверка → сервер')]]);
  fn(t3, 'Проверка → сервер', 'comWsOut', 1, 620, 300, [[ref(t3, 'WS сервер (выход)')]]);
  add({ ...base(t3, 'WS сервер (выход)', 'websocket out', 850, 300), server: '', client: WS, wires: [] });

  const cfgIn3 = linkIn(t3, 'Новая конфигурация', 135, 440, [[ref(t3, 'Подписки и регистрация')]]);
  fn(t3, 'Подписки и регистрация', 'comOnConfig', 2, 380, 440, [[ref(t3, 'MQTT вход')], [ref(t3, 'Проверка → сервер')]]);
  const mqttIn = add({
    ...base(t3, 'MQTT вход', 'mqtt in', 360, 500), topic: '', qos: '1', datatype: 'auto-detect',
    broker: BROKER, nl: false, rap: true, rh: 0, inputs: 1, wires: [[ref(t3, 'Предобработка MQTT')]],
  });
  fn(t3, 'Предобработка MQTT', 'comMqttIn', 2, 580, 500, [[ref(t3, 'Данные MQTT')], [ref(t3, 'Топики для поиска')]]);
  const scanDataOut3 = linkOut(t3, 'Топики для поиска', 785, 540);
  const scanSubsIn3 = linkIn(t3, 'Подписки поиска', 135, 500, [[mqttIn.id]]);
  inject(t3, 'Старт MQTT', { once: true, delay: '0.2' }, 650, 380, [[ref(t3, 'Подключение к MQTT')]]);
  fn(t3, 'Подключение к MQTT', 'comMqttConnect', 1, 870, 380, [[mqttIn.id]]);
  // Подписки теряются при перезапуске «MQTT вход» — после каждого подключения подписываемся заново
  add({ ...base(t3, 'Связь с MQTT', 'status', 650, 440), scope: [mqttIn.id], wires: [[ref(t3, 'Переподписка MQTT')]] });
  fn(t3, 'Переподписка MQTT', 'comMqttStatus', 1, 870, 440, [[mqttIn.id]]);
  const mqttDataOut = linkOut(t3, 'Данные MQTT', 775, 500);
  const toMqttIn = linkIn(t3, 'В MQTT', 135, 560, [[ref(t3, 'MQTT выход')]]);
  add({
    ...base(t3, 'MQTT выход', 'mqtt out', 350, 560), topic: '', qos: '', retain: '', respTopic: '',
    contentType: '', userProps: '', correl: '', expiry: '', broker: BROKER, wires: [],
  });
  catchAll(t3, 140, 620, [[ref(t3, 'Ошибки')]]);
  debug(t3, 'Ошибки', 330, 620, { full: true });

  // ── Вкладка 4. Сценарии ───────────────────────────────────────────────
  const t4 = tab('scenarios', '4. Сценарии',
    'Управление устройствами по условиям: значения датчиков, время, дни, даты. Подробно — README.md, раздел «Сценарии».');
  comment(t4, 'Как работают сценарии',
    'Сценарии — данные, не код: создаются в приложении (сервер присылает post/scenarios) или в файле\n' +
    'NR_SCENARIOS_FILE (по умолчанию scenarios.json рядом с devices.json). Копия с сервера пишется в этот файл:\n' +
    'после перезапуска сценарии работают и без сервера.\n' +
    'Режимы работы (Все дома, Охрана, Эко, Норма) приходят с сервера (post/modes), копия — в modes.json\n' +
    '(NR_MODES_FILE): после перезапуска режим восстанавливается из файла, а не сбрасывается.\n' +
    'Действия — по переходу условия (then / else); команды идут в «Команда → устройство».\n' +
    'Ручная команда из приложения отключает сценарии для этой точки на manualOverrideSec.', 170, 40);
  const toCmd4 = linkOut(t4, '→ Команды', 875, 160);
  const toNotify4 = linkOut(t4, '→ Оповещение', 875, 200);
  inject(t4, 'Старт / перечитать файлы', { once: true, delay: '1.5' }, 160, 100, [[ref(t4, 'Путь к файлу сценариев')]]);
  fn(t4, 'Путь к файлу сценариев', 'scnFile', 1, 400, 100, [[ref(t4, 'Чтение сценариев')]]);
  const scnRead = add({
    ...base(t4, 'Чтение сценариев', 'file in', 620, 100),
    filename: '', format: 'utf8', chunk: false, sendError: false, encoding: 'utf8', allProps: false,
    wires: [[ref(t4, 'Движок сценариев')]],
  });
  add({ ...base(t4, 'Нет файла сценариев', 'catch', 150, 420), scope: [scnRead.id], uncaught: false, wires: [[ref(t4, 'Ошибка файла')]] });
  fn(t4, 'Ошибка файла', 'scnNoFile', 1, 360, 420, [[ref(t4, 'Ошибки')]]);
  const scnSrv4 = linkIn(t4, 'Сценарии с сервера', 155, 160, [[ref(t4, 'Движок сценариев')]]);
  const values4 = linkIn(t4, 'Значения точек', 145, 200, [[ref(t4, 'Движок сценариев')]]);
  const manual4 = linkIn(t4, 'Ручные команды', 145, 240, [[ref(t4, 'Движок сценариев')]]);
  const cfgIn4 = linkIn(t4, 'Новая конфигурация', 155, 280, [[ref(t4, 'Движок сценариев')]]);
  inject(t4, 'Таймер 5 с', { once: true, delay: '3', repeat: '5', topic: 'tick' }, 140, 320, [[ref(t4, 'Движок сценариев')]]);
  inject(t4, 'Состояние', { topic: 'dump' }, 130, 360, [[ref(t4, 'Движок сценариев')]]);
  fn(t4, 'Движок сценариев', 'scnEngine', 4, 620, 220, [
    [toCmd4.id], [toNotify4.id], [ref(t4, 'Запись сценариев и режимов')], [ref(t4, 'Журнал сценариев')],
  ]);
  add({
    ...base(t4, 'Запись сценариев и режимов', 'file', 890, 260), filename: '', appendNewline: false, createDir: true,
    overwriteFile: 'true', encoding: 'utf8', wires: [[]],
  });
  debug(t4, 'Журнал сценариев', 890, 300, { full: false });
  catchAll(t4, 140, 480, [[ref(t4, 'Ошибки')]], true); // «файла нет» ловит свой catch
  debug(t4, 'Ошибки', 600, 450, { full: true });

  // ── Вкладка 5. Поиск устройств ────────────────────────────────────────
  const t5 = tab('scan', '5. Поиск устройств',
    'Поиск новых устройств по запросу из приложения: zigbee2mqtt/bridge/devices и топики, которых нет в devices.json.');
  comment(t5, 'Поиск новых устройств',
    'Запускается из приложения (меню «Устройства» → «Поиск»), длится 10–600 с.\n' +
    'На это время «MQTT вход» подписывается ещё и на NR_SCAN_TOPICS (по умолчанию #).\n' +
    'Собирается: список устройств zigbee2mqtt (модель, поля) и топики не из devices.json с образцом полей.\n' +
    'Ход и результат уходят на сервер (init/devicesScan) и в приложение; devices.json не меняется.', 170, 40);
  const scanCmdIn5 = linkIn(t5, 'Команды поиска', 135, 100, [[ref(t5, 'Поиск: управление')]]);
  inject(t5, 'Таймер 2 с', { once: true, delay: '2', repeat: '2', topic: 'tick' }, 140, 160, [[ref(t5, 'Поиск: управление')]]);
  fn(t5, 'Поиск: управление', 'scanCtl', 2, 380, 120, [[ref(t5, 'Подписки MQTT')], [ref(t5, '→ В сервер')]]);
  const scanSubsOut5 = linkOut(t5, 'Подписки MQTT', 605, 100);
  const toServer5 = linkOut(t5, '→ В сервер', 595, 140);
  const scanDataIn5 = linkIn(t5, 'Сообщения MQTT', 135, 240, [[ref(t5, 'Поиск: сбор')]]);
  fn(t5, 'Поиск: сбор', 'scanCollect', 0, 380, 240, []);
  catchAll(t5, 140, 320, [[ref(t5, 'Ошибки')]]);
  debug(t5, 'Ошибки', 330, 320, { full: true });

  // ── Связи между вкладками ─────────────────────────────────────────────
  connect(cfgOut, cfgIn2, cfgIn3, cfgIn4);
  connect(mqttDataOut, mqttData);
  connect(cmdOut, cmdIn, manual4);
  connect(toScn2, values4);
  connect(scnOut3, scnSrv4);
  connect(toCmd4, cmdIn);
  connect(toNotify4, notifyIn);
  connect(resendOut, resendIn);
  connect(toServer2, toServerIn);
  connect(toMqtt2, toMqttIn);
  connect(toNotify2, notifyIn);
  connect(editOut3, editIn1);
  connect(toServer1, toServerIn);
  connect(scanCmdOut3, scanCmdIn5);
  connect(scanSubsOut5, scanSubsIn3);
  connect(toServer5, toServerIn);
  connect(scanDataOut3, scanDataIn5);
  connect(irOut3, irCmdIn);

  return nodes;
}

const json = () => `${JSON.stringify(build(), null, 2)}\n`;

if (require.main === module) {
  if (process.argv.includes('--check')) {
    const ok = fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8') === json();
    process.stdout.write(ok ? 'flows.json актуален\n' : 'flows.json устарел: node build.js\n');
    process.exit(ok ? 0 : 1);
  }
  fs.writeFileSync(OUT, json());
  process.stdout.write(`записан ${path.relative(process.cwd(), OUT)}: узлов ${build().length}\n`);
}

module.exports = { build, json, loadFunction, id };
