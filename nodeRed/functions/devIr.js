// ИК-коды: хранение, обучение и проверка из приложения (README.md, раздел 3.3).
// Коды — в файле irCodesFilePath() (ir_codes.json рядом с devices.json), в памяти — global irCodes:
//   { "<id устройства>": { "<имя кода>": "<код>" } }. Команды ИК-точек берут коды оттуда (devCommand).
// Входы:
//   topic 'irFile'  — содержимое файла кодов (при старте; msg.error — файла нет: кодов пока нет);
//   topic 'tick'    — таймер: истекло ожидание кода при обучении;
//   post/devicesIr  — команда сервера { reqId, action: list | learn | cancel | send | delete, device, code };
//   данные MQTT     — сообщение передатчика (ключ «ir|<id>»): выученный код в поле ir.learned.
// Обучение: { [ir.learn]: true } в топик передатчика → ждём ir.learned до learnTimeoutSec → код в файл.
// Коды у каждого передатчика свои (ключ — id устройства); ждём код одновременно только от одного.
// Ответ серверу — init/devicesIr { reqId, action, state, device, code, error?, until?, codes }:
//   state: list | waiting | saved | timeout | cancelled | sent | deleted | error;
//   codes — имена выученных кодов по устройствам (сами коды на сервер не уходят).
// Выход 1 → «В MQTT»; выход 2 → «В сервер»; выход 3 → запись файла кодов.
// @include _common

const nr = global.get('nr');
const now = Date.now();
let codes = global.get('irCodes');

function namesOf() {
  const out = {};
  for (const dev of Object.values((nr && nr.devices) || {})) {
    if (dev.ir) out[dev.id] = Object.keys((codes || {})[dev.id] || {}).sort();
  }
  return out;
}
function reply(p) {
  const payload = { reqId: null, action: null, device: null, code: null, ...p, codes: namesOf() };
  return { payload: { type: 'init', request: 'devicesIr', payload } };
}
function saveFile() {
  return { filename: irCodesFilePath(), payload: `${JSON.stringify(codes, null, 2)}\n` };
}
function showStatus(text, fill = 'green') {
  const total = Object.values(codes || {}).reduce((n, c) => n + Object.keys(c).length, 0);
  node.status({ fill, shape: 'dot', text: text || `кодов: ${total}` });
}

// Файл кодов
if (msg.topic === 'irFile') {
  if (msg.error) {
    codes = {};
    global.set('irCodes', codes);
    node.status({ fill: 'grey', shape: 'ring', text: 'файла кодов нет — выучите коды в приложении' });
    return null;
  }
  try {
    const parsed = JSON.parse(String(msg.payload || '{}'));
    codes = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (e) {
    codes = {};
    node.error(`${irCodesFilePath()}: некорректный JSON (${e.message}) — кодов нет, файл перезапишется при обучении`, msg);
  }
  global.set('irCodes', codes);
  showStatus();
  return null;
}
if (!codes) {
  codes = {};
  global.set('irCodes', codes);
}

const pending = flow.get('irPending'); // { reqId, device, code, until }

// Таймер: истекло ожидание кода
if (msg.topic === 'tick') {
  if (!pending || now < pending.until) return null;
  flow.set('irPending', null);
  showStatus(`${pending.device}/${pending.code}: код не получен`, 'yellow');
  return [null, reply({ reqId: pending.reqId, action: 'learn', state: 'timeout', device: pending.device, code: pending.code,
    error: 'Код не получен: нажмите кнопку пульта, направив его на передатчик, и повторите' }), null];
}

// Сообщение передатчика: выученный код
if (Array.isArray(msg.keys)) {
  if (!nr) return null;
  for (const key of msg.keys) {
    if (!/^ir\|/.test(key)) continue;
    const dev = nr.devices[key.slice(3)];
    if (!dev || !dev.ir) continue;
    getState().seen[dev.id] = now; // передатчик на связи
    const learned = msg.payload && typeof msg.payload === 'object' ? msg.payload[dev.ir.learned] : undefined;
    if (typeof learned !== 'string' || !learned || !pending || pending.device !== dev.id || now > pending.until) continue;
    codes[dev.id] = { ...(codes[dev.id] || {}), [pending.code]: learned };
    flow.set('irPending', null);
    showStatus(`${dev.id}/${pending.code}: сохранён`);
    return [null, reply({ reqId: pending.reqId, action: 'learn', state: 'saved', device: dev.id, code: pending.code }), saveFile()];
  }
  return null;
}

// Команда сервера
const m = msg.payload;
if (!m || m.type !== 'post' || m.request !== 'devicesIr') return null;
const p = m.payload || {};
const base = { reqId: p.reqId || null, action: p.action || null, device: p.device || null, code: p.code || null };
const fail = (error) => [null, reply({ ...base, state: 'error', error }), null];
if (!nr) return fail('Конфигурация устройств не загружена');
if (p.action === 'list') return [null, reply({ ...base, state: 'list' }), null];

const dev = nr.devices[p.device];
if (!dev || !dev.ir) return fail(`Устройство ${p.device} не ИК-передатчик (нет ir в devices.json)`);
if (p.action === 'cancel') {
  if (pending && pending.device === dev.id) flow.set('irPending', null);
  showStatus();
  return [null, reply({ ...base, state: 'cancelled' }), null];
}
if (typeof p.code !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(p.code)) return fail('Имя кода — латиница, цифры, _ . - (до 64)');

if (p.action === 'learn') {
  // Обучение одно на все передатчики (кнопку пульта нажимают по одной): прежнее ожидание отменяется
  const replaced = pending && now <= pending.until
    ? reply({ reqId: pending.reqId, action: 'learn', state: 'cancelled', device: pending.device, code: pending.code,
      error: `Начато обучение ${dev.id}/${p.code}` })
    : null;
  const until = now + dev.ir.learnTimeoutMs;
  flow.set('irPending', { reqId: base.reqId, device: dev.id, code: p.code, until });
  showStatus(`${dev.id}/${p.code}: жду кнопку пульта…`, 'yellow');
  const waiting = reply({ ...base, state: 'waiting', until: new Date(until).toISOString() });
  return [
    { topic: dev.ir.topic, payload: { [dev.ir.learn]: true }, qos: 1, retain: false },
    replaced ? [replaced, waiting] : waiting,
    null,
  ];
}
const code = (codes[dev.id] || {})[p.code];
if (p.action === 'send') {
  if (!code) return fail(`Код «${p.code}» не выучен`);
  showStatus(`${dev.id}/${p.code}: отправлен`);
  return [{ topic: dev.ir.topic, payload: { [dev.ir.send]: code }, qos: 1, retain: false }, reply({ ...base, state: 'sent' }), null];
}
if (p.action === 'delete') {
  if (!code) return fail(`Кода «${p.code}» нет`);
  delete codes[dev.id][p.code];
  if (!Object.keys(codes[dev.id]).length) delete codes[dev.id];
  showStatus();
  return [null, reply({ ...base, state: 'deleted' }), saveFile()];
}
return fail(`Неизвестное действие ${p.action}`);
