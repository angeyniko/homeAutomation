// Правка devices.json из приложения (сервер → post/devicesEdit; README.md, раздел 3, «Редактор»).
// Вход: msg.payload — сообщение сервера { payload: { reqId, action, baseVersion, id?, device?, rooms? } }
//   action: add (device) | edit (id — прежний id, device) | delete (id) | rooms (rooms — все комнаты).
// Правка принимается, только если основана на текущей версии описания (baseVersion) и не добавляет
// новых замечаний разбора: ошибочное устройство в файл не попадёт.
// Выход 1 → «Резервная копия» (прежний текст файла, 5 копий по кругу: devices.backup-N.json);
// выход 2 → «Запись devices.json» → перечитывание файла → новое описание уходит на сервер;
// выход 3 → «→ В сервер» (init/devicesEditResult { reqId, ok, error?, code?, warnings? }).
// @include _common
// @include _devices

const BACKUPS = 5;
const PENDING_MS = 15000; // запись и перечитывание: пока идут, следующую правку не принимаем
const req = (msg.payload && msg.payload.payload) || {};
const reply = (ok, extra = {}) => ({ payload: { type: 'init', request: 'devicesEditResult', payload: { reqId: req.reqId, ok, ...extra } } });
const refuse = (code, error, extra = {}) => {
  node.warn(`правка устройств отклонена: ${error}`);
  node.status({ fill: 'red', shape: 'ring', text: `отклонено: ${code}` });
  return [null, null, reply(false, { code, error, ...extra })];
};

const nr = global.get('nr');
if (!nr || !nr.manifest || !nr.manifest.config) return refuse('NOT_LOADED', 'конфигурация устройств не загружена');
const pending = flow.get('editPendingAt') || 0;
if (Date.now() - pending < PENDING_MS && pending > (nr.loadedAt || 0)) {
  return refuse('BUSY', 'сохраняется предыдущая правка — повторите через несколько секунд');
}
if (req.baseVersion !== nr.manifest.version) {
  return refuse('CONFLICT', 'конфигурация изменилась (правка файла или с другого устройства) — обновите список и повторите');
}

const cfg = JSON.parse(JSON.stringify(nr.manifest.config));
if (!Array.isArray(cfg.devices)) cfg.devices = [];
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const indexOf = (id) => cfg.devices.findIndex((d) => d && String(d.id) === String(id));
let what;

switch (req.action) {
  case 'add': {
    if (!isObj(req.device) || !req.device.id) return refuse('BAD_REQUEST', 'нужно устройство с id');
    if (indexOf(req.device.id) !== -1) return refuse('EXISTS', `устройство ${req.device.id} уже есть`);
    cfg.devices.push(req.device);
    what = `добавлено ${req.device.id}`;
    break;
  }
  case 'edit': {
    const i = indexOf(req.id);
    if (i === -1) return refuse('NOT_FOUND', `устройства ${req.id} нет`);
    if (!isObj(req.device) || !req.device.id) return refuse('BAD_REQUEST', 'нужно устройство с id');
    const j = indexOf(req.device.id);
    if (j !== -1 && j !== i) return refuse('EXISTS', `устройство ${req.device.id} уже есть`);
    cfg.devices[i] = req.device;
    what = `изменено ${req.id}${String(req.id) !== String(req.device.id) ? ` → ${req.device.id}` : ''}`;
    break;
  }
  case 'delete': {
    const i = indexOf(req.id);
    if (i === -1) return refuse('NOT_FOUND', `устройства ${req.id} нет`);
    cfg.devices.splice(i, 1);
    what = `удалено ${req.id}`;
    break;
  }
  case 'rooms': {
    if (!isObj(req.rooms)) return refuse('BAD_REQUEST', 'нужен объект rooms');
    cfg.rooms = req.rooms;
    what = `комнат ${Object.keys(req.rooms).length}`;
    break;
  }
  default:
    return refuse('BAD_REQUEST', `неизвестное действие ${req.action}`);
}

// Новые замечания разбора — правка с ошибкой: файл не трогаем, приложение покажет, что исправить
const before = new Set(parseDevices(nr.manifest.config).warnings);
const parsed = parseDevices(cfg);
const added = parsed.warnings.filter((w) => !before.has(w));
if (added.length) return refuse('INVALID', 'в правке есть ошибки', { warnings: added });

flow.set('editPendingAt', Date.now());
const slot = ((flow.get('backupSlot') || 0) % BACKUPS) + 1;
flow.set('backupSlot', slot);
const file = devicesFilePath();
node.status({ fill: 'green', shape: 'dot', text: `${what} ${new Date().toLocaleTimeString('ru-RU')}` });
return [
  { filename: file.replace(/(\.json)?$/, `.backup-${slot}.json`), payload: nr.raw || JSON.stringify(nr.manifest.config, null, 2) },
  { filename: file, payload: `${JSON.stringify(cfg, null, 2)}\n` },
  reply(true, { action: req.action, what, backup: slot, warnings: parsed.warnings.slice(0, 50) }),
];
