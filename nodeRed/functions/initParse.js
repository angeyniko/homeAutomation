// Разбор devices.json → global 'nr' (формат — README.md, раздел 3).
// Неверное устройство или точка пропускаются с предупреждением, остальные работают.
// global 'nr' = { dID, rooms, devices: {id: устройство}, points: {ключ: точка},
//                 byTopic: {топик: [ключи]}, wildcards: [{topic, keys}], topics: [...], loadedAt }
// Выход 1 — сводка { dID, devices, points, topics, warnings } для потоков «Устройства» и «Коммуникации».
// Выход 2 — запись рабочей копии (devices.json прочитан и разобран) в lastGoodFilePath().
// Выход 3 — чтение рабочей копии, если devices.json испорчен (msg.fromLastGood — второй раз не читаем).
// nr.manifest — описание устройств для сервера (init/devices): комнаты, устройства, точки, замечания.
// @include _common
// @include _devices

const fromLastGood = msg.fromLastGood === true;
const raw = typeof msg.payload === 'string' || Buffer.isBuffer(msg.payload) ? msg.payload.toString() : null;

// Файл не разобран: работаем по рабочей копии (последний удачно разобранный devices.json)
function fail(status, text) {
  if (fromLastGood) {
    node.status({ fill: 'red', shape: 'ring', text: `рабочая копия: ${status}` });
    node.error(`рабочая копия devices.json: ${text} — конфигурация не загружена`, msg);
    return [null, null, null];
  }
  const keep = global.get('nr');
  node.status({ fill: 'red', shape: 'ring', text: keep ? `${status} — работает прежняя конфигурация` : `${status} — читаю рабочую копию` });
  node.error(`devices.json: ${text}`, msg);
  // Конфигурация уже в памяти (перечитали испорченный файл) — оставляем её, файл не трогаем
  if (keep) return [null, null, null];
  return [null, null, { filename: lastGoodFilePath(), fromLastGood: true, reason: `${status}: ${text}` }];
}

let cfg = msg.payload;
if (raw !== null) {
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    return fail('ошибка JSON', `некорректный JSON (${e.message})`);
  }
}
if (!cfg || typeof cfg !== 'object' || !DID_RE.test(String(cfg.dID || ''))) {
  return fail('нет dID', 'dID обязателен (латиница, цифры, _ и -, до 64 символов)');
}

const parsed = parseDevices(cfg);
const { warnings } = parsed;
if (fromLastGood) warnings.unshift(`devices.json не прочитан (${msg.reason || 'ошибка'}) — работает рабочая копия`);
const nr = { dID: cfg.dID, ...parsed, loadedAt: Date.now() };
delete nr.warnings;
nr.manifest = { ...buildManifest(cfg, parsed, fromLastGood ? 'lastGood' : 'file'), loadedAt: new Date(nr.loadedAt).toISOString() };
// Текст файла — для резервной копии перед правкой из приложения
nr.raw = raw !== null ? raw : JSON.stringify(cfg, null, 2);
global.set('nr', nr);

warnings.forEach((w) => node.warn(w));
const summary = {
  dID: nr.dID,
  devices: Object.keys(nr.devices).length,
  points: Object.keys(nr.points).length,
  topics: nr.topics,
  warnings,
};
node.status({
  fill: warnings.length ? 'yellow' : 'green',
  shape: 'dot',
  text: `${nr.dID}: устройств ${summary.devices}, точек ${summary.points}${warnings.length ? `, замечаний ${warnings.length}` : ''}`,
});
// Рабочая копия: только для разобранного devices.json и только при изменении (меньше записей на SD-карту)
let lastGood = null;
if (!fromLastGood && raw !== null) {
  const h = hash32(raw);
  if (flow.get('lastGoodHash') !== h) {
    flow.set('lastGoodHash', h);
    lastGood = { filename: lastGoodFilePath(), payload: raw };
  }
}
return [{ topic: 'config', payload: summary }, lastGood, null];
