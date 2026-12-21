// Движок сценариев (вкладка «4. Сценарии»). Формат сценария — README.md, раздел «Сценарии».
// Вход по msg.topic:
//   scenarios/file   — файл сценариев (payload — текст), при старте и по кнопке;
//   post/scenarios   — сценарии с сервера (payload — сообщение сервера), сохраняются в файл;
//   modes/file       — файл режимов работы (payload — текст), при старте и по кнопке;
//   post/modes       — режимы с сервера { active: [id] }, сохраняются в файл режимов;
//   config           — новая конфигурация устройств: сценарии разбираются заново;
//   values           — значения точек от «Нормализации»: payload [{ key, value }], msg.ts;
//   post/setpoints, post/system — ручная команда (приложение, Telegram): переопределение
//                      сценариев на manualOverrideSec;
//   tick             — таймер: время суток, forSec, stale, задержки, повторы;
//   dump             — состояние сценариев в отладку.
// Действия выполняются по переходу условия: стало истинным — then, ложным — else.
// Выход 1 → «Команды» (devCommand); 2 → «Оповещение»; 3 → запись файлов сценариев и режимов; 4 → журнал.
// Режимы — точки mode|<id> (true/false) в S.values: смена режима пересчитывает сценарии с этим условием.
// @include _common
// @include _scenario

const STARTUP_GRACE_MS = 60 * 1000; // после старта onUnknown: 'else' не срабатывает, ждём данные
const LOG_SIZE = 200;
const now = Date.now();
const out = [[], [], [], []];

function getS() {
  let s = flow.get('scn');
  if (!s) {
    s = {
      raw: null, compiled: null, startedAt: now,
      values: {}, st: {}, claims: {}, rate: {}, rateWarned: {}, log: [],
    };
    flow.set('scn', s);
  }
  return s;
}
const S = getS();
const nr = global.get('nr');

function log(id, ev, text, important = true) {
  const e = { t: new Date(now).toISOString(), id, ev, text };
  S.log.push(e);
  if (S.log.length > LOG_SIZE) S.log.splice(0, S.log.length - LOG_SIZE);
  if (important) out[3].push({ topic: `${id}: ${ev}`, payload: e });
}

function findSc(id) {
  return S.compiled ? S.compiled.list.find((x) => x.id === id) : null;
}

// ── Загрузка сценариев ────────────────────────────────────────────────
function load(raw, source) {
  const prev = S.compiled;
  S.raw = raw;
  if (!nr) {
    S.compiled = null;
    node.status({ fill: 'grey', shape: 'ring', text: 'ждём конфигурацию устройств' });
    return;
  }
  const c = SCN.compile(raw, nr);
  // Состояние неизменённых сценариев сохраняется; изменённые и удалённые начинают заново
  for (const id of Object.keys(S.st)) {
    if (!prev || !c.raws[id] || prev.raws[id] !== c.raws[id] || !c.list.find((x) => x.id === id)) delete S.st[id];
  }
  for (const [key, cl] of Object.entries(S.claims)) {
    if (cl.by !== 'manual' && !S.st[cl.by]) delete S.claims[key];
  }
  S.compiled = c;
  for (const [id, errs] of Object.entries(c.invalid)) {
    node.warn(`сценарий ${id}: ${errs.join('; ')} — отключён`);
    log(id, 'ошибка', errs.join('; '));
  }
  log('*', 'загружено', `${source}: сценариев ${c.list.length}, с ошибками ${Object.keys(c.invalid).length}`);
}

function parseRaw(p) {
  if (typeof p === 'string' || Buffer.isBuffer(p)) {
    try {
      return JSON.parse(p.toString());
    } catch (e) {
      node.error(`сценарии: некорректный JSON (${e.message})`, msg);
      return undefined;
    }
  }
  return p && typeof p === 'object' ? p : undefined;
}

// ── Режимы работы ─────────────────────────────────────────────────────
// Ключи mode|<id>, значение которых изменилось; null — режимы не изменились
function applyModes(active, source) {
  const ts = now;
  const changed = [];
  for (const [key, value] of Object.entries(SCN.modeValues(active))) {
    const prev = S.values[key];
    if (!prev || prev.value !== value) changed.push(key);
    S.values[key] = { value, ts };
  }
  S.modes = (Array.isArray(active) ? active : []).filter((id) => SCN.MODES.includes(id));
  log('*', 'режимы', `${source}: ${S.modes.length ? S.modes.join(', ') : 'ни один не выбран'}`, changed.length > 0);
  return changed.length ? changed : null;
}

// ── Команды ───────────────────────────────────────────────────────────
// Точку держит сценарий старшего приоритета, пока его состояние не сменилось;
// после ручной команды — каждый сценарий ждёт свой manualOverrideSec
function blockedBy(sc, key) {
  const cl = S.claims[key];
  if (!cl) return null;
  if (cl.by === 'manual') return now - cl.ts < sc.opt.overrideSec * 1000 ? 'ручное управление' : null;
  if (cl.by === sc.id || cl.priority <= sc.priority) return null;
  const holder = findSc(cl.by);
  const hs = S.st[cl.by];
  return holder && holder.enabled && hs && hs.active === cl.state ? `сценарий «${holder.title}»` : null;
}

// Сценарий снова применяет текущее состояние к точке (точку отпустили)
function reapply(sc, key) {
  const st = S.st[sc.id];
  if (!sc.enabled || !st || st.active === null) return;
  for (const act of (st.active ? sc.then : sc.else)) {
    if (act && act.k === 'set' && act.key === key && !act.delaySec) execSet(sc, act, st.active);
  }
}

function releaseClaims(sc, state) {
  const keep = new Set((state ? sc.then : sc.else).filter((a) => a && a.k === 'set').map((a) => a.key));
  const freed = [];
  for (const [key, cl] of Object.entries(S.claims)) {
    if (cl.by === sc.id && !keep.has(key)) {
      delete S.claims[key];
      freed.push(key);
    }
  }
  return freed;
}

function rateOk(key, settings) {
  const list = (S.rate[key] || []).filter((t) => now - t < 60000);
  S.rate[key] = list;
  if (list.length < settings.maxCommandsPerMin) {
    list.push(now);
    delete S.rateWarned[key];
    return true;
  }
  return false;
}

function execSet(sc, act, state) {
  const point = nr.points[act.key];
  if (!point) return;
  const why = blockedBy(sc, act.key);
  if (why) {
    log(sc.id, 'пропуск', `${point.item_name}: точку держит ${why}`, false);
    return;
  }
  const value = SCN.actionValue(act, S.values);
  if (value === undefined) {
    log(sc.id, 'пропуск', `${point.item_name}: нет значения источника`);
    return;
  }
  if (sc.mode === 'test') {
    log(sc.id, 'тест', `${point.room}/${point.item_name} ← ${JSON.stringify(value)}`);
    return;
  }
  const settings = S.compiled.settings;
  if (!rateOk(act.key, settings)) {
    if (!S.rateWarned[act.key]) {
      S.rateWarned[act.key] = true;
      out[1].push({ payload: { severity: 'warning', title: 'Сценарии', room: point.room, item_name: point.item_name,
        message: `Слишком частые команды в ${point.room}/${point.item_name} (больше ${settings.maxCommandsPerMin} в минуту) — проверьте сценарии` } });
    }
    log(sc.id, 'ограничение', `${point.item_name}: больше ${settings.maxCommandsPerMin} команд в минуту`);
    return;
  }
  S.claims[act.key] = { by: sc.id, priority: sc.priority, state, ts: now };
  out[0].push({
    topic: `scenario/${sc.id}`,
    payload: {
      type: 'post', request: point.request, name: nr.dID,
      payload: { room: point.room, item_name: point.item_name, setKey: point.item_name, value, source: 'scenario', scenario: sc.id },
    },
  });
  log(sc.id, 'команда', `${point.room}/${point.item_name} ← ${JSON.stringify(value)}`);
}

function exec(sc, act, state, flags = {}) {
  if (act.k === 'set') return execSet(sc, act, state);
  if (act.k === 'notify') {
    if (flags.start || flags.repeat) return; // оповещения — только на настоящем переходе
    if (sc.mode === 'test') return log(sc.id, 'тест', `оповещение: ${act.text}`);
    out[1].push({ payload: { message: act.text, severity: act.severity, level: act.level, title: sc.title } });
    log(sc.id, 'оповещение', act.text);
  }
}

function runActions(sc, st, state, flags) {
  st.lastRun = now;
  for (const act of (state ? sc.then : sc.else)) {
    if (!act) continue;
    if (act.delaySec > 0) {
      if (!flags.repeat) st.pending.push({ at: now + act.delaySec * 1000, act, state }); // повтор отложенные не трогает
      continue;
    }
    exec(sc, act, state, flags);
  }
}

// ── Вычисление сценария ───────────────────────────────────────────────
function step(sc) {
  if (!sc.enabled) return;
  const st = S.st[sc.id] = S.st[sc.id] || { active: null, since: now, mem: {}, pending: [], lastRun: 0 };
  const settings = S.compiled.settings;
  let r = SCN.evaluate(sc.when, { values: S.values, now, tzOffsetMin: settings.tzOffsetMin, startedAt: S.startedAt, mem: st.mem });
  if (r === null) {
    if (sc.opt.onUnknown !== 'else' || now - S.startedAt < STARTUP_GRACE_MS) return;
    r = false;
  }
  if (st.active === null) {
    st.active = r;
    st.since = now;
    log(sc.id, r ? 'старт: активен' : 'старт: неактивен', sc.opt.onStart === 'apply' ? 'применено' : 'без действий');
    if (sc.opt.onStart === 'apply') runActions(sc, st, r, { start: true });
    return;
  }
  if (r !== st.active) {
    const hold = (st.active ? sc.opt.minOnSec : sc.opt.minOffSec) * 1000;
    if (now - st.since < hold) return; // минимальное время в состоянии
    st.active = r;
    st.since = now;
    st.pending = st.pending.filter((p) => p.state === r); // отложенные действия прежнего состояния отменяются
    log(sc.id, r ? 'сработал' : 'отпустил', r ? 'then' : 'else');
    const freed = releaseClaims(sc, r);
    runActions(sc, st, r, {});
    // Освобождённые точки применяют другие сценарии (старший приоритет — первым)
    for (const key of freed) {
      for (const other of S.compiled.list) if (other !== sc && other.targets.includes(key) && !S.claims[key]) reapply(other, key);
    }
    return;
  }
  if (sc.opt.repeatSec > 0 && now - st.lastRun >= sc.opt.repeatSec * 1000) runActions(sc, st, r, { repeat: true });
}

function runPending() {
  for (const sc of S.compiled.list) {
    const st = S.st[sc.id];
    if (!st || !st.pending.length) continue;
    const due = st.pending.filter((p) => p.at <= now);
    st.pending = st.pending.filter((p) => p.at > now);
    for (const p of due) if (p.state === st.active && sc.enabled) exec(sc, p.act, p.state, {});
  }
}

// Окончилось ручное управление для сценария → он применяет своё состояние к точке
function expireManual() {
  for (const [key, cl] of Object.entries(S.claims)) {
    if (cl.by !== 'manual') continue;
    const users = S.compiled.list.filter((sc) => sc.targets.includes(key));
    for (const sc of users) {
      if (cl.done.includes(sc.id) || now - cl.ts < sc.opt.overrideSec * 1000) continue;
      cl.done.push(sc.id);
      reapply(sc, key);
      if (S.claims[key] !== cl) break; // точку занял сценарий
    }
    if (S.claims[key] === cl && users.every((sc) => cl.done.includes(sc.id))) delete S.claims[key];
  }
}

function manualCommand(m) {
  const p = m.payload || {};
  if (p.source === 'scenario') return;
  const room = firstOf(p.room);
  const item = m.request === 'setpoints'
    ? (p.setKey || p.item_name || (p.key !== undefined ? `s${p.key}` : null))
    : (p.item_name || p.key || null);
  if (!room || !item) return;
  const key = itemKey(m.request, room, item);
  const value = p.value !== undefined ? p.value : p.item_value;
  // Виртуальная уставка приложения (нет в devices.json): значение известно только из команд
  if (!nr || !nr.points[key]) {
    if (value !== undefined) S.values[key] = { value: typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value, ts: now };
    return true;
  }
  const users = S.compiled ? S.compiled.list.filter((sc) => sc.targets.includes(key)) : [];
  if (users.length) {
    S.claims[key] = { by: 'manual', ts: now, done: [] };
    const sec = Math.max(...users.map((sc) => sc.opt.overrideSec));
    log('*', 'ручное управление', `${room}/${item}: сценарии не меняют точку до ${Math.round(sec / 60)} мин (у каждого свой срок)`);
  }
  return false;
}

// ── Разбор входа ──────────────────────────────────────────────────────
const topic = String(msg.topic || '');
let evalAll = false;
let changedKeys = null;

if (topic === 'scenarios/file') {
  const raw = parseRaw(msg.payload);
  if (raw === undefined) return null;
  // Копия с сервера важнее локального файла: файл читается, только пока сервер ничего не прислал
  if (S.source === 'server') {
    node.status({ fill: 'blue', shape: 'dot', text: 'файл пропущен: действуют сценарии сервера' });
    return null;
  }
  S.source = 'file';
  load(raw, 'файл');
  evalAll = true;
} else if (topic === 'post/scenarios') {
  const raw = msg.payload && msg.payload.payload;
  if (!raw || typeof raw !== 'object') return null;
  S.source = 'server';
  // engine: 'server' — сценарии выполняет сервер (AUTOMATION_ENGINE): набор пустой, движок молчит
  S.engine = raw.engine === 'server' ? 'server' : 'nodered';
  load(raw, 'сервер');
  // Копия на случай работы без сервера. Путь — не только из узла «Путь к файлу сценариев»:
  // при старте Node-RED сервер присылает сценарии раньше, и копия оставалась устаревшей
  const file = flow.get('scnFile') || scenariosFilePath();
  out[2].push({ filename: file, payload: JSON.stringify(raw, null, 2) });
  evalAll = true;
} else if (topic === 'modes/file') {
  const raw = parseRaw(msg.payload);
  if (raw === undefined) return null;
  // Как и сценарии: копия с сервера важнее файла
  if (S.modesSource === 'server') return null;
  S.modesSource = 'file';
  changedKeys = applyModes(raw && raw.active, 'файл') || [];
} else if (topic === 'post/modes') {
  const raw = msg.payload && msg.payload.payload;
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.active)) return null;
  S.modesSource = 'server';
  changedKeys = applyModes(raw.active, 'сервер') || [];
  // Копия для работы без сервера: после перезапуска режимы восстанавливаются из файла, а не сбрасываются
  out[2].push({ filename: modesFilePath(), payload: JSON.stringify({ active: S.modes, changedAt: raw.changedAt || null, changedBy: raw.changedBy || null }, null, 2) });
} else if (topic === 'config') {
  if (S.raw) load(S.raw, 'новая конфигурация устройств');
  S.st = {};
  evalAll = true;
} else if (topic === 'values') {
  const ts = msg.ts || now;
  changedKeys = [];
  for (const x of Array.isArray(msg.payload) ? msg.payload : []) {
    const prev = S.values[x.key];
    if (!prev || prev.value !== x.value) changedKeys.push(x.key);
    S.values[x.key] = { value: x.value, ts };
  }
} else if (topic === 'post/setpoints' || topic === 'post/system') {
  if (manualCommand(msg.payload || {})) evalAll = true;
} else if (topic === 'tick') {
  evalAll = true;
} else if (topic === 'dump') {
  const c = S.compiled;
  const list = c ? c.list.map((sc) => {
    const st = S.st[sc.id] || {};
    return {
      id: sc.id, title: sc.title, enabled: sc.enabled, mode: sc.mode, priority: sc.priority,
      active: st.active === undefined ? null : st.active,
      since: st.since ? new Date(st.since).toISOString() : null,
      pending: (st.pending || []).length,
    };
  }) : [];
  return [null, null, null, { topic: 'Сценарии', payload: {
    source: S.source || null, modes: S.modes || null, modesSource: S.modesSource || null, scenarios: list, invalid: c ? c.invalid : {}, claims: S.claims,
    values: Object.keys(S.values).length, log: S.log.slice(-30),
  } }];
}

if (S.compiled && nr) {
  if (topic === 'tick') {
    expireManual();
    runPending();
  }
  for (const sc of S.compiled.list) {
    if (evalAll || (changedKeys && sc.refs.some((k) => changedKeys.includes(k)))) step(sc);
  }
  const active = S.compiled.list.filter((sc) => S.st[sc.id] && S.st[sc.id].active === true).length;
  const bad = Object.keys(S.compiled.invalid).length;
  node.status(S.engine === 'server' && S.source === 'server'
    ? { fill: 'blue', shape: 'ring', text: 'сценарии выполняет сервер' }
    : {
      fill: bad ? 'yellow' : 'green',
      shape: 'dot',
      text: `сценариев ${S.compiled.list.length}, активно ${active}${bad ? `, с ошибками ${bad}` : ''}${S.source === 'server' ? ' (сервер)' : ''}`,
    });
}

return [out[0].length ? out[0] : null, out[1].length ? out[1] : null, out[2].length ? out[2] : null, out[3].length ? out[3] : null];
