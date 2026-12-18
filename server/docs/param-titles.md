# Свои названия параметров

Плашка показывает стандартное название по ключу параметра: `dTemp01`, `dTemp02` — обе «Температура».
Своё название («Температура на улице») задаётся для любого параметра любого устройства — датчика, реле,
уставки, состояния — и видно **всем пользователям объекта**: на плашках, в сценариях, в уведомлениях и в
Telegram-боте.

## 1. Как пользоваться

Иконка плашки (та же, что открывает уведомление) → блок **«Название параметра»** вверху экрана.
Пусто — стандартное название (оно же — подсказка в поле). Сохраняется при закрытии экрана.
Менять может уровень 3 и выше (как правку устройств); остальные блок не видят.

Если у параметра есть уведомление, сервер сам меняет в нём название — окно уведомления и Telegram покажут новое.

## 2. Почему так

- Название относится к **точке конфигурации** — комната + раздел + имя (`room02|sensors|dTemp02`), а не к
  типу устройства. Поэтому механизм один для всех устройств: Zigbee, Modbus, Tasmota, состояния и уставки.
- `devices.json` и `<dID>.json` (их пишет Node-RED) не меняются: переименование не требует перезапуска Node-RED
  и не теряется, когда Node-RED перезаписывает конфигурацию.
- Название накладывается на `room._meta["<section>|<item>"].title` — это поле уже читают плашки (MainBody),
  выбор точки в сценариях (`scenarioModel.pointOptions`) и Telegram (`objectView`). Поэтому новых мест,
  где нужно учитывать своё название, нет.

## 3. Хранение и протокол

`<DATA_DIR>/<dID>_titles.json` — создаётся при первом переименовании:

```json
{ "room02|sensors|dTemp02": { "title": "Температура на улице", "updatedAt": "2026-12-19T09:00:00.000Z", "updatedBy": "ivan" } }
```

| Запрос | Уровень | Ответ |
|---|---|---|
| `get/paramTitles` | 1 | `response/paramTitles` `{ items: { "<room>\|<section>\|<item>": title } }` |
| `post/paramTitles` `{ room, section, item, title }` | 3 | `response/paramTitlesSuccess` `{ key, title, delivered }`; всем окнам объекта — `response/paramTitles`. `title: ""` — стандартное. Ошибка — `error/paramTitlesError` `{ code }`: `BAD_TITLE` (раздел не `sensors`/`system`/`setpoints`, название длиннее 60), `LIMIT` (больше 500) |

Приложение запрашивает названия при входе и переподключении; конфигурация, пришедшая позже, получает их
повторно (`config/SET_CONFIG`). Снятие названия возвращает прежнее значение `_meta` без перезапроса конфигурации.

## 4. Код

| Часть | Файлы |
|---|---|
| сервер | `services/paramTitleService.js` (файл, рассылка, переименование в уведомлении, `applyTitles` для Telegram), `messageHandlers.js`, `authConfig.js`, `configStore.js` (тип `titles`), `telegramService.js` (`readConfig`) |
| приложение | `utils/paramTitles.js` (`overlayTitles`), `store/modules/paramTitles.js`, `store/modules/config.js` (`SET_PARAM_TITLES`), `components/NotificationScreen.vue` (блок «Название параметра») |
| тесты | `server/tests/unit/paramTitles.test.js`, `messageHandlers.test.js`; `client/src/tests/unit/paramTitles.spec.js`, `NotificationScreen.spec.js` |

Названия комнат задаются в `devices.json` (раздел `rooms`, экран «Устройства»); названия камер — в `cameras.json`.
