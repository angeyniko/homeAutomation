# Инструкции для проекта serverApp

## Стек и окружение
- Node.js 20+ (глобальный `fetch`; joi 18, @aws-sdk и serialport требуют 20+); статистике (`STATISTICS_ENABLED=true`) нужен Node.js 22.13+ — встроенный `node:sqlite`, системный `ffmpeg` для видео, CommonJS: `require` / `module.exports`, в каждом модуле `'use strict'`.
- Express используется только как HTTP-сервер (`SERVER_PORT`) с CORS. Весь обмен данными идёт по WebSocket (библиотека `ws`), см. раздел «Обмен данными по WebSocket». HTTP-эндпоинты для обмена данными не добавлять.
- Настройки только из `conf.env` (dotenv). Переменная, заданная в окружении терминала, перекрывает `conf.env` — при старте сервер пишет в лог их имена (`ENV_OVERRIDES` в `authConfig`). Новый параметр: читать в `services/authConfig.js`, `notifyConfig.js`, `videoConfig.js` или `serviceConfig.js` (демо-период и ТО), задавать значение по умолчанию, описывать в `conf.env`.
- Секреты (`JWT_SECRET`, `AUTH_MASTER_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_REGISTRATION_CODE`, пароли, ключи S3, пароль RTSP) хранятся только в окружении. В логи, ответы клиентам и сообщения об ошибках не попадают.

## Стиль кода
- ES6+, `async/await`, отступ 2 пробела, одинарные кавычки, точки с запятой.
- Только `let` и `const`, `var` не использовать.
- Комментарии на русском и по делу: шапка модуля (назначение, формат данных) и неочевидные решения. Закомментированный код не оставлять.
- jQuery, DOM API и браузерные объекты не использовать.

## Настройки (conf.env)
- `conf.env` читает **только** `services/envLoader.js` (`loadEnv()`; его вызывают `logger.js` и `authConfig.js`). Другие вызовы `dotenv.config` не добавлять. Поиск: текущая папка, затем папка сервера; найденная становится текущей, поэтому относительные пути из `conf.env` считаются от неё.
- Каталог конфигураций — только через `envLoader.dataDir()` (не задан → `.configData`); прямое `process.env.DATA_DIR` не использовать.
- Без `conf.env` сервер не запускается (`services/startupCheck.js`, код 78). Новая обязательная настройка или файл — проверка туда же, с командами для исправления.
- Асинхронные функции, которые запускаются таймером или «в фоне» (`setInterval`, вызов без `await`), всегда с `.catch(e => logger.logErrorMessage(...))`: ошибка должна попасть в журнал, а не в `unhandledRejection`.

## Логирование
- Логирование сервера — через `services/logger.js`: `logInfoMessage`, `logDevMessage`, `logErrorMessage` (исключение — `console.*` пользователя, см. ниже). Формат: `[Модуль] - функция - сообщение`. Функции принимают несколько аргументов (объекты выводятся через `util.inspect`).
- Уровень `LOG_LEVEL`: `error` — только ошибки; `info` (по умолчанию) и `production` — ошибки и info; `dev` — всё; `none` — ничего (только для тестов). Канал `dev_video` (`logger.logVideoMessage`, префикс `[VIDEO]`) — отладка только видеосервиса, добавляется к уровню через запятую (`LOG_LEVEL=dev_video` = info + видео); `dev` включает его тоже. Строки видеосервиса по событию камеры пишутся только в этот канал, с номером события `<камера>#<n>`. Каждый уровень включает более важные, поэтому ошибки вне тестов пишутся всегда.
- Вызовы `console.*` (отладочный вывод) добавляет и удаляет только пользователь. Claude их не добавляет, не удаляет и не переводит на `logger.js`; при ревью и правках проверяет только корректность их работы (не роняют процесс, не выводят секреты, не мешают тестам). Собственные сообщения Claude пишет через `logger.js`.
- Сырые входящие сообщения логировать только через `logger.redactSecrets()` (маскирует `password`, `oldPassword`, `newPassword`, `token`).

## Структура проекта
- `serverapp.js` — точка входа: Express, WS-серверы, маршрутизация сообщений. Бизнес-логики не содержит.
- `services/` — бизнес-логика: `auth`, `authConfig`, `userStore`, `notifyConfig`, `notifyService`, `telegramService`, `videoConfig`, `videoStreamService` (одна камера), `videoHub` (камеры, подписки, доставка), `notificationRules` (условия, окно контроля — чистые функции), `notificationStore` (файлы уведомлений и кадры), `notificationService` (проверка условий и рассылка событий), `commandGateway` (единый механизм команд изменения: приложение и Telegram-бот), `scenarioStore` (сценарии: схема и файл), `scenarioService` (правка сценариев, доставка в Vue, автоматику и NodeRED), `scenarioEngine` (условия сценариев — чистые функции), `scenarioCatalog` (точки объекта для автоматики), `scenarioRunner` (выполнение сценариев одного объекта), `automationService` (автоматика объектов: входы, таймер, команды, журнал), `regulatorStore` (регуляторы: схема и файл), `regulatorEngine` (расчёты регулятора — чистые функции), `regulatorRunner` (выполнение регуляторов одного объекта), `regulatorService` (правка регуляторов, доставка в Vue и автоматику), `features` (модули, включаемые в conf.env: клиент получает их при входе), `eventBus` (шина событий для наблюдателей: журнал автоматики, уведомления, режимы), `statisticsConfig` (что записывает статистика: схема, перевод старой «Аналитики»), `statisticsStore` (SQLite-файл статистики объекта: запись, свёртки, чтение, сроки хранения), `statisticsService` (статистика: правила записи, буфер, сброс на диск, события, запросы; загружается только при `STATISTICS_ENABLED=true`), `statisticsChart` (график картинкой для Telegram: SVG → PNG), `objectView` (комнаты и параметры объекта для текстовых интерфейсов), `telegramCommands` (команды бота /info, /set, /alarm, /photo, /mode, /chart, /object), `messageHandlers`, `messageStore`, `configStore`, `validate`, `logger`, `modbusTCPBridge`, `modbusRTUBridge`, `envLoader` (единственная загрузка `conf.env`, `dataDir()`), `startupCheck` (проверка настройки до загрузки модулей: критичная ошибка — сообщение `[startup] ✖` с командами и выход с кодом 78; новая обязательная настройка или файл — добавляйте проверку сюда).
- `classes/` — классы: `wsManager`, `modBusTCPManager`, `telegramBot`.
- `scripts/` — CLI администрирования (`authAdmin.js`).
- `tools/` — инструменты разработчика, не загружаются сервером: `modbusSlaveEmulator.js` (эмулятор Modbus TCP-устройства), `modbusDiag.js` (чтение всех тегов карты с устройства), `modbusRtuCheck.js` + `ptyPair.py` (проверка Modbus RTU на виртуальных портах), `videoLoadTest.js` + `fakeFfmpeg.js` (нагрузочная проверка видео без камер), `cameraCheck.js` (диагностика камеры Hikvision / HiWatch по ISAPI: сервер тревог, детектор, область, расписание, часы, кодек).
- `modBus/` — Modbus RTU (`modbusMaster`, `modbusSlave`, `modbusManager`, `modbusUtils`), к серверу подключается через `services/modbusRTUBridge.js` при `MODBUS_RTU_ENABLED=true` (конфиг `MODBUS_RTU_CONF`). Все обращения Master к шине идут через одну очередь: на RS-485 запросы не должны пересекаться. Slave проверяет CRC входящих кадров и отбрасывает искажённые без ответа; параметры порта (`baudRate`, `parity`, `dataBits`, `stopBits`) у Slave и Master задаются одинаково. Устройство Master различается по `id` (по умолчанию `dID`): несколько устройств одного `dID` обязаны иметь разные `id`, повтор `id` или тега (`dID|request|room|name`) пропускается с ошибкой в логе.
- `gpio.js` — GPIO через sysfs (замок, датчики двери), включается `MANAGE_DOOR`.
- `docs/` — инструкции для настройки: `cameras.md`, `modbus-tcp.md`, `modbus-rtu.md`, `notifications.md` (уведомления: алгоритм, протокол, схемы кода сервера и клиента; копия — в репозитории клиента), `scenarios.md` (сценарии автоматизации: формат, протокол; выполняет их сервер), `regulators.md` (регуляторы: поддержание уставки, сезон, периоды, протокол), `statistics.md` (статистика: включение, что записывается, хранение, протокол, графики в приложении и Telegram). Меняется поведение или параметр, описанный в инструкции, — инструкция обновляется в том же изменении.
- `tests/` — Jest: `unit/<модуль>.test.js`, `integration/*.integration.js`, `modbusRTU/*.test.js`, общий `setup.js`, помощники в `helpers/`.
- Сервис с зависимостями оформляется как фабрика `createXService(deps)` плюс синглтон-обёртка. Так его можно тестировать с фейками.

## Разделение ответственности: сервер, клиент, Node-RED
- **Логика управления — на сервере, настройка — в клиенте.** События, сценарии, режимы, уставки и алгоритмы регулирования (поддержание параметра по уставке) выполняет сервер; пользователь создаёт и настраивает их в приложении.
- **Node-RED — только слой устройств:** опрос конечных устройств (MQTT, Zigbee и др.), нормализация значений в точки `room|item`, выполнение команд записи в устройство (`devices.json`: `set`, `map`, ИК-коды и т. п.), обучение и хранение того, что нужно самому устройству. Решений «когда и что включить» Node-RED не принимает.
- Новую логику управления в потоки Node-RED не добавлять. Если для алгоритма устройству не хватает команды или точки, в Node-RED добавляется команда или точка, а алгоритм пишется на сервере.
- Сценарии выполняет сервер (`automationService`, `docs/scenarios.md`). Переходный выключатель `AUTOMATION_ENGINE=nodered` возвращает выполнение движку Node-RED (`scnEngine`); пока этот движок не удалён, формат сценариев меняется синхронно в `scenarioStore.js`, `scenarioEngine.js` и `nodeRed/functions/_scenario.js`.
- Команды автоматики идут через `commandGateway` с `source: "automation"` — тем же путём, что команды приложения. Ручные команды (`app`, `telegram`) автоматика видит через `onExecuted` и не трогает точку `manualOverrideSec`.
- Статистика (`statisticsService`) только наблюдает: на управление не влияет, команд не отдаёт, Node-RED в ней не участвует. Новый источник событий для неё — через `eventBus` (без подписчиков `emit` ничего не делает) или вызов из `serverapp.js` при `statistics !== null`; модуль статистики в других сервисах напрямую не подключать.

## Обмен данными по WebSocket

Весь обмен между NodeRED и сервером и между клиентом (Vue 3) и сервером идёт только по WebSocket. Внешние каналы (Telegram Bot API, S3, RTSP-камера) подключаются только через свои сервисы.

### Каналы
| Канал | Порт (env, по умолчанию) | Клиент | Аутентификация | Heartbeat (ping / таймаут) |
|---|---|---|---|---|
| Dashboard | `WSD_PORT_IN` (9202) | Vue 3 | JWT-сессия: `auth/login` или `auth/resume` | 180 с / 370 с |
| NodeRED | `WSR_PORT_IN` (9200) на `WSR_HOST` (127.0.0.1), включается `NODERED_ENABLED` | NodeRED | нет (доверенный канал) | 240 с / 500 с |

- Порт NodeRED не защищён токеном (`AUTH_STRICT` пока не реализован), поэтому по умолчанию слушает только `127.0.0.1` (`WSR_HOST`). Если NodeRED работает на другой машине, задать `WSR_HOST` адресом внутреннего интерфейса и ограничить доступ файрволом.
- Соединение регистрируется в `wsManager` (`VUE_connections`, `nRED_connections`) и получает `clientId`. Сессия Vue привязана к `clientId` и удаляется при закрытии соединения.
- Получатели рассылок определяются по `dID` соединения. `dID` ставится при `auth/login` или `auth/resume` (Vue) и из первого сообщения (NodeRED). Соединение без `dID` рассылок не получает.

### Формат сообщения
Текстовый кадр JSON (UTF-8), бинарные кадры не используются:
```
{ "type": "...", "request": "...", "name": "<dID>", "payload": { ... }, "time": "..." }
```
- `type` — класс сообщения (см. ниже), `request` — конкретный запрос или ответ.
- `name` — `dID` источника данных. Исключения: `server` в `info/serverConnected` и `unknown` в служебных ответах.
- `payload` — всегда объект (может быть пустым `{}`).
- `time` — служебное поле, добавляет сервер (при пересылке строка даты, в оповещениях ISO 8601). Клиент его не отправляет.
- Допустимые значения `type` для входящих сообщений задаёт `validType` (`validate.js`).

### Направления и типы
| Направление | type | Допустимые request |
|---|---|---|
| Vue → сервер | `auth` | `login`, `resume` (без сессии); `logout`, `refresh`, `changePassword`, `resetOwnPassword`, `profile`, `updateProfile`, `telegramLinkCode`, `telegramUnlink` (нужна сессия) |
| Vue → сервер | `get` | `config`, `statisticsConfig`, `statisticsQuery`, `statisticsEvents`, `statisticsInfo` (статистика, только при `STATISTICS_ENABLED`), `schedules`, `scenarios`, `scenariosState`, `regulators`, `notification`, `notificationStatus`, `notificationSnapshot`, `messages`, `devices`, `devicesScan`, `devicesIr`, `videoCameras`, `videoSnapshot`, `videoStatus` |
| Vue → сервер | `post` | `setpoints`, `system`, `sensors`, `wsConnect`, `videoSubscribe`, `devicesEdit` (уровень 3; `action: add \| edit \| delete \| rooms`), `devicesScan` (уровень 3; `action: start \| stop`), `devicesIr` (уровень 3; `action: list \| learn \| cancel \| send \| delete`), `notification` (`action: create \| edit \| delete`), `scenarios` (`action: create \| edit \| delete \| enable \| settings`), `regulators` (уровень 3; те же `action`), `statisticsConfig` (уровень 2; `action: param \| deleteParam \| regulator \| events \| view \| deleteView`), `add/del/update` + `schedules`, администрирование: `createUser`, `linkUserToDataSource`, `userConfigRequest`, `userConfigEdit`, `resetUserPassword`, `deleteUser` |
| NodeRED → сервер | `init` | `init_ws` — регистрация соединения; `devices` — описание устройств объекта; `devicesEditResult` — ответ на правку устройств; `devicesScan` — ход и итог поиска устройств; `devicesIr` — ИК-коды: ход обучения и имена выученных кодов |
| NodeRED → сервер | `post` | данные датчиков (`payload.room`, `item_name`, `item_value`; необязательно `item_type`, `title`, `group`) |
| NodeRED → сервер | `message` | `notify` — оповещение |
| Сервер → Vue | `response` | успешный ответ на запрос |
| Сервер → Vue | `error` | ошибка запроса, `payload: { message, code? }` |
| Сервер → Vue | `info` | служебное (`serverConnected`) |
| Сервер → Vue | `post` | push: данные от NodeRED и других клиентов того же `dID`, кадры камер (`videoSnapshot`), события уведомлений (`notificationEvent`) |
| Сервер → Vue | `message` | push: оповещение |
| Сервер → NodeRED | `post` | команды от Vue того же `dID`; `post/scenarios` — набор сценариев (при `AUTOMATION_ENGINE=server` — пустой, `engine: "server"`); `message/telegramIn` — текст из Telegram |

Тип, которого нет в таблице направления, сервер игнорирует. Vue может отправлять только `auth`, `get`, `post` (`DASH_ALLOWED_TYPES`).

### Обработка входящего сообщения от Vue
1. `JSON.parse` и `checkMessage`: `validType`, для `post` ещё `validPost`. Невалидное сообщение отбрасывается без ответа и логируется.
2. Проверка, что `type` разрешён для Dashboard. Иначе сообщение отбрасывается без ответа.
3. `auth.checkMessageAccess(clientId, type, request, name)`: сессия, уровень (`REQUIRED_LEVEL`), `name === dID` сессии (кроме уровня 4 — администратора системы; уровень 3 ограничен своим объектом). Отказ даёт `error/accessError` с `payload: { code, message, type, request }`, коды `NO_SESSION`, `FORBIDDEN`, `DID_MISMATCH`.
4. Маршрутизация: `auth` → `handleAuth`, `get` → `handleGet`, `post` → `handlePost`, затем пересылка (см. «Рассылка»).

### Обработка входящего сообщения от NodeRED
1. `checkMessage`; при ошибке сообщение отбрасывается. Для `message` дополнительно `validMessage`.
2. Сообщение с `name`, не прошедшим `cfg.isValidDID`, отбрасывается целиком. Если соединению ещё не назначен `dID`, он берётся из `name` первого валидного сообщения. Дальше `dID` не меняют.
3. `init/init_ws` обновляет соединение; `post` ставится в очередь `messageStore` и пересылается клиентам Vue; `message` передаётся в `notifyService.dispatch`.

### Правила для клиента Vue 3
- После подключения сервер отправляет `info/serverConnected`.
- Первое сообщение: `auth/login` (`payload: { username, password }`) или `auth/resume` (`payload: { token }`). Успех приходит как `response/loginSuccess` с `token`, `username`, `userlevel`, `dID`, `mustChangePassword`, `profile`, `service`. До этого любой другой запрос получит `accessError/NO_SESSION`.
- `service` в `loginSuccess` (`services/serviceConfig.js`): `{ now, demo: { endsAt } | null, maintenance: { dueAt, url } | null }`, время в мс, `now` — часы сервера. Демо (`DEMO_MODE`, `DEMO_END_DATE`): после `endsAt` клиент показывает информационный попап при каждом нажатии, действия и сервер не блокируются. ТО (`MAINTENANCE_ENABLED`, `MAINTENANCE_DATE`, `MAINTENANCE_URL`): после `dueAt` — попап со ссылкой раз в месяц, отметку о показе хранит клиент. Дата наступает в 00:00 МСК; неверная — функция выключена, причина в логе при старте.
- Во всех сообщениях `name` равен `dID` пользователя.
- Сессия живёт, пока открыто соединение: по бездействию она не истекает и заканчивается только при `auth/logout`, отзыве (смена пароля, уровня, dID, блокировка, удаление) или закрытии соединения. После переподключения нужен новый `auth/resume` с сохранённым токеном. При `TOKEN_REVOKED`, `BAD_TOKEN` или `TIMEOUT` выполнить повторный вход.
- Таймаут входа `AUTH_TIMEOUT_MS` (60 с, `0` — выключен): соединение, которое столько времени остаётся без сессии (после подключения, logout или отзыва), получает `error/accessError` с `code: 'TIMEOUT'` и закрывается с кодом `4401` (`auth timeout`). Проверка идёт периодически, поэтому фактическое закрытие наступает с задержкой до четверти таймаута (не меньше 5 с, не больше 60 с).
- Срок жизни токена (`JWT_EXPIRES`) ограничивает только `auth/resume`; чтобы сохранённый токен не истёк, продлевайте его через `auth/refresh`.
- Токен продлевается запросом `auth/refresh`; при `mustChangePassword: true` требовать смену пароля.
- Корреляционного идентификатора нет: ответ сопоставляется по `request`. Не отправлять параллельно два одинаковых запроса.
- Имена ответов:
  - `auth`: `response/<request>Success` и `error/<request>Error` (исключения: `resume` отвечает `loginSuccess` / `resumeError`; `profile` и `telegramLinkCode` отвечают под своим именем; общая ошибка — `authError`).
  - `get`: `response/<ресурс>` (имя совпадает с `request`) и `error/<request>Error`.
  - `post`: `response/<действие>Success` и `error/<действие>Error`, конкретные имена задаёт обработчик в `messageHandlers.js`.
- Реконнект с нарастающей паузой; сервер закрывает соединения без ответа на ping.

### Правила для NodeRED
- Подключаться к `WSR_PORT_IN`. Параметр `?id=` необязателен и только логируется.
- Первым сообщением отправить `init/init_ws` с `name = dID`, иначе соединение не получит команд от Vue.
- Сразу после `init_ws` и после каждого перечитывания `devices.json` отправлять описание устройств: `{ "type": "init", "request": "devices", "name": "<dID>", "payload": manifest }`.
  - `manifest = { version, loadedAt, source: "file" | "lastGood", warnings: [..], rooms: { room01: { title, group } }, devices: [{ id, title, topic, room, timeoutSec, connectItem, points: [{ request, room, item_name, type, writable, min, max }] }], config }`; `config` — разобранный `devices.json` целиком (по нему приложение редактирует устройства); лишние поля отбрасываются, точек не больше 5000.
  - Сервер (`services/deviceCatalog.js`) хранит копию в `.configData/<dID>_devices.json` (пишет только при новой `version`), переносит `title`/`group` комнат в config-файл, создаёт комнаты, в которых есть точки, и при изменении config-файла рассылает его приложениям этого `dID` (`response/config`).
  - `source: "lastGood"` — Node-RED не смог прочитать `devices.json` и работает по рабочей копии: сервер пишет ошибку в журнал.
  - `get/devices` (уровень 2) → `response/devices { manifest, notInManifest }`: описание (или `null`, если Node-RED его ещё не присылал) и точки config-файла, которых в описании нет (удалены из `devices.json` или пришли из другого источника, например Modbus).
  - При новой `version` сервер сам рассылает `response/devices` приложениям этого `dID` с уровнем 3 (открытый редактор обновляется без запроса).
- Правка устройств из приложения (редактор, уровень 3; nodeRed/README.md, раздел 3.1):
  - Vue → сервер: `post/devicesEdit { action: "add" | "edit" | "delete" | "rooms", baseVersion, id?, device?, rooms? }`. Не рассылается другим клиентам.
  - Сервер → NodeRED этого `dID`: `{ "type": "post", "request": "devicesEdit", "name": "<dID>", "payload": { reqId, action, baseVersion, id?, device?, rooms? } }`. Нет подключённого NodeRED — сразу ошибка `NODERED_OFFLINE`.
  - NodeRED → сервер: `{ "type": "init", "request": "devicesEditResult", "name": "<dID>", "payload": { reqId, ok, code?, error?, action?, what?, backup?, warnings? } }`. Отказы: `NOT_LOADED`, `BUSY`, `CONFLICT` (`baseVersion` не совпала), `BAD_REQUEST`, `EXISTS`, `NOT_FOUND`, `INVALID` (правка добавляет замечания разбора — они в `warnings`). При успехе NodeRED сохраняет `devices.backup-N.json`, пишет и перечитывает `devices.json` и присылает новое описание.
  - Сервер → Vue: `response/devicesEditSuccess { ok, action, what, backup, warnings }` или `error/devicesEditError { message, code, action, warnings }`. Нет ответа NodeRED за 10 с — `TIMEOUT`.
- Поиск новых устройств (уровень 3; nodeRed/README.md, раздел 3.2):
  - Vue → сервер: `post/devicesScan { action: "start" | "stop", durationSec }` (10–600 с) → `response/devicesScanSuccess { action, reqId, durationSec }` или `error/devicesScanError { message, code }` (`NODERED_OFFLINE`, `BAD_REQUEST`). Не рассылается другим клиентам.
  - Сервер → NodeRED этого `dID`: `{ "type": "post", "request": "devicesScan", "name": "<dID>", "payload": { reqId, action, durationSec? } }`.
  - NodeRED → сервер: `{ "type": "init", "request": "devicesScan", "name": "<dID>", "payload": { reqId, state: "running" | "done" | "stopped", startedAt, until, durationSec, patterns, messages, dropped, zigbee: { base, devices: [{ ieee, name, model, vendor, description, supported, interviewed, disabled, exposes }] } | null, topics: [{ topic, count, retain, fields?: [{ path, kind, value }], kind?, value? }] } }` — ход и итог; не больше 1,5 МБ.
  - Сервер хранит последний результат в памяти (по `dID`) и рассылает его приложениям этого `dID` с уровнем 3: `response/devicesScan`. `get/devicesScan` (уровень 3) → последний результат или `null`.
- ИК-коды передатчиков (уровень 3; nodeRed/README.md, раздел 3.3). Коды хранит NodeRED (`ir_codes.json`), на сервер приходят только их имена:
  - Vue → сервер: `post/devicesIr { action: "list" | "learn" | "cancel" | "send" | "delete", device, code }` → `response/devicesIrSuccess { reqId, action, device, code }` или `error/devicesIrError { message, code }` (`NODERED_OFFLINE`, `BAD_REQUEST`). Не рассылается другим клиентам.
  - Сервер → NodeRED этого `dID`: `{ "type": "post", "request": "devicesIr", "name": "<dID>", "payload": { reqId, action, device?, code? } }`.
  - NodeRED → сервер: `{ "type": "init", "request": "devicesIr", "name": "<dID>", "payload": { reqId, action, state: "list" | "waiting" | "saved" | "timeout" | "cancelled" | "sent" | "deleted" | "error", device, code, error?, until?, codes: { "<id>": [имена] } } }`.
  - Сервер хранит последний ответ в памяти и рассылает его приложениям этого `dID` с уровнем 3: `response/devicesIr`. `get/devicesIr` (уровень 3) → последний ответ или `null`.
- Безопасные значения: точки с `safe` в `devices.json` NodeRED сам переводит в безопасное значение после `safeAfterSec` без связи с сервером (nodeRed/README.md, раздел 3.4) — это защита слоя устройств, не логика управления.
- Датчики отправлять как `post` с обязательными `room`, `item_name`, `item_value`. Сервер ставит их в очередь по ключу `type|name|request|room|item_name`: повтор с тем же ключом заменяет значение. Очередь обрабатывается каждые 15 с, до 3 повторов с паузой не меньше 5 с: значение меняет config-файл в кэше (`configStore.markDirty`) и сразу видно всем читателям; на диск config-файл пишется одной записью раз в `CONFIG_FLUSH_SEC` (по умолчанию 180 с) и при остановке сервера (`configStore.flushDirty`). Сбой питания — теряются значения в файле не старше `CONFIG_FLUSH_SEC`; после переподключения Node-RED присылает все последние значения заново.
- Оповещения: `{ "type": "message", "request": "notify", "name": "<dID>", "payload": { "level": 1, "message": "...", "severity": "alarm", "title": "...", "room": "...", "item_name": "..." } }`.
  - `level` (1..3, по умолчанию 1) — минимальный уровень получателя (`permissionLevel >= level`).
  - `message` — текст (обязательно, до 3500 символов).
  - `severity`: `info` | `ok` | `warning` | `alarm`, по умолчанию `info`.
  - Остальные поля необязательны. Лишние поля `payload` отбрасываются.
  - Сервер добавляет `time`, `payload.id`, `payload.source` и подавляет одинаковые сообщения в течение `NOTIFY_DEDUP_TTL_MS`.
- От сервера NodeRED получает `post` от Vue (кроме служебных), `post/scenarios` (`AUTOMATION_ENGINE=server` — `{ settings, scenarios: {}, engine: "server" }` после каждого `init_ws` и каждой правки: движок Node-RED молчит; `nodered` — весь файл `{ settings, scenarios }`, если у dID есть сценарии; `docs/scenarios.md`) и `message/telegramIn` с `payload: { level, message, from: { source, username, uid } }`.
- Не отправлять NodeRED-сообщения чужого `dID`: соединение привязано к одному `dID`.
- Готовые потоки Node-RED (инициализация устройств, опрос MQTT и команды, коммуникации) — отдельный репозиторий `git@github.com:angeynik/nRed.git`, ветка `main` (инструкция — его `README.md`). Меняется протокол NodeRED — обновляются и потоки.

### Рассылка
- `post` от Vue пересылается всем остальным соединениям Vue с тем же `dID` (кроме отправителя) и, если включён NodeRED (`NODERED_ENABLED`), соединениям NodeRED этого `dID`. Сервер добавляет `time`.
- Команды изменения (`post` от Vue и `/set` Telegram-бота) выполняются одним механизмом — `commandGateway.execute({ dID, message, clientId })`: новый источник команд подключать только через него, не писать в config-файл напрямую. `handlePost` возвращает `{ ok, error, code }`, мосты Modbus сообщают результат записи через `onResult`. У бота нет соединения (`clientId: null`) — изменение получают все клиенты dID.
- Команду, относящуюся к тегу Modbus TCP/RTU, выполняет мост: она не пересылается и не обрабатывается `handlePost`. Мост сохраняет значение в config-файл и рассылает его Vue (`post` с `item_name`/`item_value`) только после подтверждения записи устройством; при отказе отправитель получает `error/modbusWriteError`, а файл не меняется.
- `post` от NodeRED пересылается всем соединениям Vue с этим `dID`.
- Запросы из `NO_BROADCAST_POST` (`authConfig.js`) не пересылаются никому: они содержат пароли и данные учётных записей.
- Оповещения (`message`) и снимки камеры (`post/videoSnapshot`) идут не через `broadcast`, а адресно: сессии Vue с нужным `dID` и уровнем (`notifyService`, `videoHub`). Соединение без сессии их не получает.
- Оповещения дополнительно уходят в Telegram привязанным пользователям; уведомления по условиям с каналом `telegram`/`both` — через `telegramService.sendNotificationEvent` (событие со звуком, сброс беззвучно, кадры камер фото, в сообщении — dID). Оповещение доступно после переподключения запросом `get/messages` (последние `NOTIFY_HISTORY_SIZE` сообщений на `dID`).
- Видео (`services/videoHub.js`): 1–16 камер из `cameras.json` (`VIDEO_CAMERAS_FILE`, по умолчанию `$DATA_DIR/cameras.json`, образец `cameras.example.json`). Без файла он создаётся: камера из `VIDEO_RTSP_URL` (если задан — `cam01`, с архивом) и `VIDEO_MOCK_CAMERAS` муляжей (`source: test`, по умолчанию 4); после создания все камеры — только в файле, `VIDEO_RTSP_URL` не используется. Путь к файлу — абсолютный в логе `videoHub`. Настройка камер — `docs/cameras.md`. У камеры `id`, `title`, `source` (`rtsp(s)://…` или `test` — ffmpeg генерирует картинку, эмуляция без устройства), `dID`, `minLevel`, `previewIntervalMs`, `fullIntervalMs`, `maxWidth`, `quality`, `archive`. Камеру видят сессии с одним из её `dID` и уровнем `>= minLevel`: `dID` — строка, список или `"*"` (все пользователи; для реальной камеры — предупреждение в логе). По умолчанию `dID` камеры — `VIDEO_DID` (строка, JSON-список, список через запятую или `*`; разбор — `parseDIDSetting`), без него — `DEFAULT_USER_DID`, у муляжей — `"*"`. Кадр сериализуется один раз на каждый dID получателей, `name` — dID получателя.
  - Кадр: `post/videoSnapshot`, `name` — dID получателя, `payload: { cameraId, title, image (base64 JPEG), mimeType, size, timestamp }`. Кадр сериализуется один раз на dID получателей; клиенту с переполненным буфером (`bufferedAmount` > 1 МБ) кадр пропускается.
  - Подписка: `post/videoSubscribe`, `payload: { cameras: [id…], full: id | null }` → `response/videoSubscribeSuccess` с принятыми (доступными) камерами. Миниатюры — не чаще `previewIntervalMs`, камера `full` — не чаще `fullIntervalMs`; новым камерам последний кадр отправляется сразу. Пустой список — кадров нет. Без подписки соединение получает миниатюры всех доступных камер (прежнее поведение). Подписка живёт, пока открыто соединение: после переподключения клиент подписывается снова. Не пересылается (`NO_BROADCAST_POST`).
  - `get/videoCameras` → `{ cameras: [{ id, title, status: online | starting | offline, lastFrameAt, previewIntervalMs, fullIntervalMs }] }`; `get/videoSnapshot` с `payload.cameraId` (без него — первая доступная камера); `get/videoStatus` (уровень 3) — статистика по камерам.
  - `cameras.json` перечитывается на лету (`fs.watchFile`, опрос 2 с): изменённые камеры перезапускаются, новые запускаются, удалённые останавливаются и убираются из подписок; порядок — как в файле. Клиентам Vue уходит `response/videoCameras` с новым списком (без запроса). Файл с ошибкой JSON — работающие камеры не трогаются. Наличие ffmpeg проверяется асинхронно при старте, без ffmpeg — ошибка в логе с подсказкой.
  - ffmpeg на камеру кодирует JPEG с частотой `min(previewIntervalMs, fullIntervalMs)`; архив MP4/S3 — только при `archive: true` (у `test` архива нет).
  - Проверка без камер: `tools/videoLoadTest.js` (N камер × M клиентов, доставка, задержка, трафик, CPU/RAM; `--ffmpeg fake` — `tools/fakeFfmpeg.js` без кодирования).
- Сценарии автоматизации (`services/scenarioService.js`, подробно — `docs/scenarios.md`): сервер хранит `<dID>_scenarios.json`, проверяет (`scenarioStore`) и выполняет (`automationService`; `AUTOMATION_ENGINE=nodered` — выполняет NodeRED). Состояние для приложения — `get/scenariosState` (уровень 2; сценарии и регуляторы).
- Регуляторы (`services/regulatorService.js`, подробно — `docs/regulators.md`): `<dID>_regulators.json`, проверка — `regulatorStore`, выполнение — `automationService` вместе со сценариями (общие приоритеты, ручное управление, лимит команд). `get/regulators` (уровень 2) → `response/regulators`; `post/regulators { action, configData }` (уровень 3, `NO_BROADCAST_POST`) → `response/regulators` всем Vue `dID` с уровнем ≥ 2, автору `response/regulatorsSuccess { action, id }`, ошибка — `error/regulatorsError`.
- Статистика (`services/statisticsService.js`, подробно — `docs/statistics.md`): только при `STATISTICS_ENABLED=true` (иначе модуль не загружается, запросы получают `error/<request>Error` с `code: STATISTICS_DISABLED`); `loginSuccess.features.statistics` говорит клиенту, показывать ли её. Что записывать — `<dID>_statistics.json` (старый формат «Аналитики» переводится при чтении), данные — `<STATISTICS_DIR>/<dID>.sqlite`. `get/statisticsConfig` (уровень 1) → `{ config, notes, settings }`; `post/statisticsConfig { action, configData }` (уровень 2, `NO_BROADCAST_POST`) → `response/statisticsConfig` всем Vue `dID`, автору `response/statisticsConfigSuccess { action, id }`, ошибка — `error/statisticsConfigError`. `get/statisticsQuery { reqId, series, from, to | period, points, events }` → `{ reqId, from, to, resolution, step, series: [{ key, title, unit, kind, points: [[ts, avg, min, max]] }], events }`; `get/statisticsEvents { reqId, from, to, types, refs, limit }` → `{ reqId, from, to, events }`; `get/statisticsInfo` → размер, серии, сроки. Время — секунды.
- Режимы работы (`services/modeService.js`, `modeStore.js`, подробно — `docs/modes.md`): `<dID>_modes.json`; «Все дома» — только при первом создании файла, дальше режимы читаются из файла (охрана не снимается перезапуском). Список режимов и пары исключения одинаковы в `modeStore.js`, `client/src/utils/modes.js`, `nodeRed/functions/_scenario.js`.
  - `get/scenarios` (уровень 2) → `response/scenarios`: файл или `{ settings: по умолчанию, scenarios: {} }`.
  - `post/scenarios { action: 'create'|'edit'|'delete'|'enable'|'settings', configData }` (уровень 2, не пересылается — `NO_BROADCAST_POST`): после записи весь файл уходит `response/scenarios` всем Vue этого `dID` с уровнем ≥ 2 (включая автора) автоматике сервера и `post/scenarios` соединениям NodeRED этого `dID`; автору — `response/scenariosSuccess { action, id, delivered }`. Ошибка — `error/scenariosError` (`BAD_SCENARIO`, `EXISTS`, `NOT_FOUND`, `LIMIT`, `BAD_ACTION`).
  - `init/init_ws` от NodeRED → сервер отправляет ему сценарии, если файл есть (нет файла — NodeRED работает по своей копии).
- Уведомления по условиям (`services/notificationService.js`, подробно — `docs/notifications.md`):
  - Файлы в `DATA_DIR`: `<dID>_notification.json` — условия `{ "<room>:<section>:<item>": item }` (одно уведомление на параметр), `<dID>_notification_status.json` — статусы `{ id: { status: 'ON'|'OFF', read: 'OFF', eventId, since, value, text, channel, attachments } }`. Статусы пишет только служба; `read` на сервере всегда `'OFF'` (прочтение — только на клиенте). Кадры активных уведомлений — `NOTIFICATION_MEDIA_DIR/<dID>/<eventId>_<cameraId>.jpg`, удаляются при сбросе.
  - `get/config` отвечает `config`, затем `notification` и `notificationStatus`, если файлы есть (нет файла — нет ответа: уведомлений ещё не создавали). Отдельно — `get/notification`, `get/notificationStatus`; `get/notificationSnapshot { id, cameraId }` → `{ id, cameraId, title, image, mimeType, timestamp }` или `error/notificationSnapshotError` (`NO_SNAPSHOT`).
  - `post/notification { action: 'create'|'edit'|'delete', configData }` (уровень 2, не пересылается — `NO_BROADCAST_POST`): запись проверяет `notificationStore.validateItem` (Joi), затем служба рассылает `response/notification` (вся конфигурация) **всем** Vue этого `dID`, включая автора, автору — `response/notificationSuccess { action, id }`, и сразу проверяет условия. Ошибка — `error/notificationError` (`BAD_NOTIFICATION`, `LIMIT`, `NOT_FOUND`, `BAD_ACTION`).
  - Служба раз в `NOTIFICATION_CHECK_INTERVAL_MS` берёт значение `<dID>.json` → `[room][section][item].value`: уведомление ON, если момент в интервалах суток **и** периодах календаря (московское время; пусто — без ограничения) и условие выполнено; иначе OFF (в том числе вне окна контроля). ON держится до сброса, повторных событий нет. Событие — `post/notificationEvent` всем Vue `dID` (независимо от канала: статус нужен для обводки плашки), Telegram — при `channel` `telegram`/`both` (текст + кадры). Удалённое активное уведомление сбрасывается с `reason: 'removed'`.
  - Значения датчиков попадают в config-файл (в кэше) через очередь `messageStore` (раз в 15 с), поэтому событие отстаёт от показания до 15 с + интервал проверки. Запись файла на диск (`CONFIG_FLUSH_SEC`) на задержку не влияет.

### Права доступа (`REQUIRED_LEVEL`)
- Уровень 1 — просмотр и управление: `get` `config`, `statisticsConfig`, `statisticsQuery`, `statisticsEvents`, `statisticsInfo`, `messages`, `videoCameras`, `videoSnapshot`, `notification`, `notificationStatus`, `notificationSnapshot`, `modes`; `post` `setpoints`, `system`, `sensors`, `wsConnect`, `videoSubscribe`. Уведомления получают все пользователи `dID`.
- Уровень 2 — настройки: `get` `schedules`, `scenarios`; `post` `notification` (создание, правка, удаление уведомлений), `scenarios` (сценарии автоматизации), `modes` (режимы работы; в боте — `/mode`), `statisticsConfig` (что записывает статистика, сохранённые графики), `add/del/update` расписаний.
- Уровень 3 — администратор своего объекта: `get/videoStatus`; `post` `devicesEdit`, `devicesScan`, `devicesIr`, `createUser`, `userConfigRequest`, `userConfigEdit`, `resetUserPassword`, `deleteUser` — только для пользователей своего `dID` и не уровня 4 (иначе `FOREIGN_USER`); назначить уровень 4 нельзя (`LEVEL_TOO_HIGH`); `createUser` — всегда в свой `dID`; `userConfigRequest` — только свой объект.
- Уровень 4 — администратор системы (`authConfig.SUPER_LEVEL`): любой `dID` (проверка `DID_MISMATCH` его не касается), пользователи всех объектов, назначение уровня 4, `linkUserToDataSource` (перенос пользователя в другой объект — только он).
- Пароль по умолчанию (`defaultPassword` в записи пользователя, наружу — только `hasDefaultPassword`): пароль, заданный администратором (`createUser`, `authAdmin setPassword`, `resetUserPassword` с `newPassword`; у первого пользователя — `DEFAULT_USER_PASSWORD`). Свой пароль (`auth/changePassword`) его не меняет. `resetUserPassword` без `newPassword` (и `authAdmin resetPassword`) удаляет пароль пользователя, возвращает пароль по умолчанию, ставит `mustChangePassword` и отзывает сессии; нет пароля по умолчанию — ошибка `NO_DEFAULT_PASSWORD`. Сам пользователь — `auth/resetOwnPassword` (кнопка «Сбросить пароль» в профиле): то же для своей записи, ответ `resetOwnPasswordSuccess`, затем сервер завершает все его сессии, включая текущую.
- Неизвестный `request` получает `_default` своего типа (уровень 1). Для запросов, влияющих на безопасность, всегда задавать уровень явно.

### Правила разработки WebSocket-обмена
- Новый запрос добавлять во всех местах сразу: обработчик в `messageHandlers.js`, уровень в `REQUIRED_LEVEL`, при необходимости схема в `validate.js`, `NO_BROADCAST_POST` для запросов с секретами, тесты, строка в таблицах этого раздела.
- Ответы клиенту отправлять через `wsManager.sendToConnection`. Push многим клиентам: напрямую `ws.send`, предварительно проверив `readyState === OPEN` (для больших сообщений ещё `bufferedAmount`) и сериализовав сообщение один раз.
- Успех: `type: 'response'`, имя `<действие>Success` или имя ресурса. Ошибка: `type: 'error'`, имя `<действие>Error`, `payload: { message, code }`. `code` — стабильный машинный код (`NO_USER`, `LAST_ADMIN`, ...), `message` — текст для пользователя. Внутренние детали и стеки клиенту не отправлять.
- Сообщения, не прошедшие валидацию, молча отбрасываются. Не добавлять ответы на невалидный ввод без согласования: это раскрывает схему.
- `name` из сообщения Vue не считать доверенным: данные и права определять по сессии (`auth.getSession`). Для push-каналов выбирать получателей только по сессии (`dID` и уровень).
- Обработчик не должен блокировать цикл событий: тяжёлую работу выполнять асинхронно или через очередь.
- Изменения протокола делать совместимыми: добавлять поля и запросы, не менять смысл существующих. Каждое изменение сразу отражать в этом разделе.

## Безопасность и доступ
- Каждое сообщение Vue проходит `checkMessage` и `auth.checkMessageAccess` (см. «Обработка входящего сообщения от Vue»).
- Уровни доступа описаны в разделе «Права доступа». Новый `request` обязательно добавлять в `REQUIRED_LEVEL`.
- `dID` допускает только `^[A-Za-z0-9_-]{1,64}$` (`cfg.isValidDID`): он используется в именах файлов. Проверка стоит на всех уровнях:
  - `validPost` требует, чтобы `name` был допустимым `dID`; `validMessage` — тоже;
  - `checkMessageAccess` отклоняет недопустимый `name` с `DID_MISMATCH` для любого уровня, включая администратора;
  - канал NodeRED отбрасывает сообщения с недопустимым `name`;
  - `configStore.resolveConfigPath` бросает `BAD_DID` / `BAD_CONFIG_NAME`, а `writeFileSafely` — `BAD_PATH` для пути вне `DATA_DIR`. Новый код, превращающий данные в путь, обязан идти через `resolveConfigPath`.
- Пользователи:
  - пароли только bcrypt;
  - наружу отдавать только `userStore.toPublic()` (без хеша и `telegram.chatId`);
  - при смене уровня, dID, пароля или блокировке — `tokenVersion++` и `auth.invalidateUserSessions()`;
  - нельзя удалить или понизить последнего администратора, нельзя понизить, заблокировать или удалить себя.
- Telegram (`docs/telegram.md`): только личные чаты. Подключение — диалог «код регистрации (`TELEGRAM_REGISTRATION_CODE`) → логин → пароль» (сообщение с паролем бот удаляет, проверка — `userStore.verifyCredentials`) или одноразовый код из приложения (`/start КОД`, TTL). Ошибки подключения (неверный код, логин/пароль) считаются по чату: после `TELEGRAM_BAD_CODE_LIMIT` чат блокируется на `TELEGRAM_BAD_CODE_LOCK_MS` (сутки) — его сообщения не обрабатываются; блокировки в `TELEGRAM_BLOCKS_FILE`, переживают перезапуск. Один чат может быть привязан к нескольким учётным записям (разные dID, `findAllByTelegramChatId`), у записи — один чат. Отправка одному чату — один раз (`uniqueChats`). Лимит частоты входящих — `TELEGRAM_RATE_PER_MIN` (нажатия кнопок — отдельно, ×3). Команды бота (`telegramCommands`): `/set` только с подтверждением кнопкой, права — `REQUIRED_LEVEL.post`, диапазон — лимиты конфигурации, каждое изменение — в лог (логин, чат, старое → новое). Текст без команды в NodeRED не пересылается (временно отключено).
- Видео: сервис камеры следит за ffmpeg (watchdog при отсутствии кадров, перезапуск с нарастающей паузой), перед стартом останавливает осиротевший ffmpeg по pid-файлу (у каждой камеры свой `ffmpeg-<id>.pid`). Пароль RTSP маскируется во всех логах (`maskUrl`), локальный архив ограничен `VIDEO_TMP_MAX_MB`.


## Документация установки и настройки

- **При любой доработке обновляется [INSTALL.md](../INSTALL.md)** — общая инструкция по установке и настройке объекта (сервер, Node-RED, приложение, брокер, nginx, /serve). Новая или изменённая переменная `conf.env`, значение по умолчанию, порт, каталог, служба, шаг установки или обновления, способ проверки — всё это попадает в INSTALL.md в том же коммите, что и код. Подробности остаются в документах частей (`server/docs/*.md`, `nodeRed/README.md`, `conf_example`), INSTALL.md ссылается на них.
- Изменилось поведение, которое видит пользователь или установщик, — запись в «Истории» `server/README.md` (раздел «Следующая версия (в работе)» до выпуска).

## Версии
- Номер версии — поле `appVersion` в `client/package.json`, `server/package.json`, `nodeRed/package.json` (формат `0.0.3.7`). Поле `version` не трогать.
- **В работе версии частей могут различаться. При выпуске в `main` клиент и сервер обязательно получают одинаковую версию** (номер выпуска). **Node-RED — ту же версию, только если в его коде были изменения** с прошлого выпуска; не было (менялась только документация `*.md`) — его версию не трогаем. Поэтому Node-RED может быть старше сервера по номеру, но не новее.
- Менять номер только скриптом из корня репозитория: `node scripts/version.js X.X.X.X` — пишет `appVersion` клиенту и серверу, обновляет таблицы в `VERSION.md`, а Node-RED — если его код менялся с последнего тега `version_*` (тогда же пересобирает `nodeRed/flows.json`, куда версия встроена); `--nodered` / `--no-nodered` — обновить / не трогать Node-RED принудительно. Проверка: `node scripts/version.js --check` (клиент = сервер, Node-RED не новее сервера); тест `server/tests/unit/versions.test.js` проверяет то же и что `flows.json` собран с версией Node-RED.
- Текущие версии, совместимость частей, таблица выпусков и как узнать версию на объекте — `VERSION.md` в `client/`, `server/`, `nodeRed/` (одинаковые). Таблицы между метками `versions:current` / `versions:releases` обновляет `scripts/version.js`, руками не править; тест `versions.test.js` проверяет, что они совпадают с `package.json`.
- Где видна версия:
  - сервер — в логе при старте: `[Serverapp] - версия 0.0.3.6 (сборка 23b8105)` (`services/version.js`), приложению — в `loginSuccess.service.serverVersion`;
  - Node-RED — в `init_ws` (`payload.version`); сервер сверяет её со своей (`services/versionCheck.js`): та же или старше — информация в журнале, новее сервера или не сообщена — ошибка `[version] - Node-RED <dID>: …`;
  - приложение — первая плашка «Настройки» (`AppSettings`): версия и сборка (`vue.config.js`: `VUE_APP_VERSION` / `VUE_APP_COMMIT`), версия сервера и предупреждение, если они различаются.
- Версия сборки = `appVersion` + короткий хеш коммита: им отличаются сборки между выпусками.
- На объекте сервер и сборка приложения обновляются вместе (одна версия); потоки Node-RED — когда вышла их новая версия (INSTALL.md, раздел 11).
- Выпуск новой версии (по запросу пользователя «новая версия»):
  1. `node scripts/version.js X.X.X.X` (следующий номер — последняя цифра +1, если пользователь не назвал другой); скрипт сам решает, обновлять ли Node-RED, и пишет об этом;
  2. добавить в `server/README.md` раздел «История» → `### version_X_X_X_X — ДД.ММ.ГГ` со сгруппированными доработками (сервер, Node-RED, приложение) и числом тестов;
  3. закоммитить в рабочую ветку (`fix/server-stability`), слить в `main` (fast-forward), поставить аннотированный тег `version_X_X_X_X` на `main`, отправить ветки и тег.
  Номер в `appVersion` клиента и сервера, заголовке README и теге должен совпадать; версия Node-RED указывается в разделе README, если она обновлялась, иначе — «без изменений».

## Тесты
- Jest (`npm test`). На каждый новый или изменённый модуль создавать или обновлять тесты в `tests/`.
- Сеть, файловую систему и WS не использовать напрямую: фейки, моки или временные каталоги (`os.tmpdir()`). Реальные запросы к Telegram и S3 запрещены, ffmpeg в юнит-тестах подменяется фейковым процессом (`spawn` передаётся в фабрику).
- Тесты зависят только от `tests/setup.js` (тихий лог `LOG_LEVEL=none`, тестовый `JWT_SECRET`, `DATA_DIR` во временном каталоге). Глобальных моков нет: каждый тест сам подменяет `fs`, логгер и другие модули. История вызовов моков очищается перед каждым тестом (`clearMocks` в `jest.config.js`).
- Пути в тестах относительно файла теста: из `tests/unit/` — `../../services/...`, `../../classes/...`.
- Перед завершением работы прогонять весь набор.
