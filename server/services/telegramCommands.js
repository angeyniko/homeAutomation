// services/telegramCommands.js
// Команды Telegram-бота для подключённого чата (docs/telegram.md, раздел «Команды»):
//
//   /object [dID]                — выбор объекта (конфигурации), если чат подключён к нескольким
//   /info [все | комната | параметр | камеры]  — текущее состояние объекта
//   /photo [все | камера]        — кадры камер
//   /alarm [активные | все]      — уведомления
//   /set [комната параметр значение]  — изменить уставку или переключатель «Состояния устройств»
//   /mode [режим [вкл|выкл]]     — режимы работы (Все дома, Охрана, Эко, Норма): показать, переключить
//   /chart [комната [параметр] [сутки|неделя|месяц|год]] — график статистики картинкой
//                                  (только при STATISTICS_ENABLED=true, docs/statistics.md)
//
// Аргументы — через пробел, без них — кнопки (inline keyboard). /set всегда заканчивается
// подтверждением кнопкой; запись идёт тем же путём, что из приложения (executeCommand →
// commandGateway: мост Modbus или handlePost + рассылка всем клиентам dID). Права — как в
// приложении (REQUIRED_LEVEL.post[setpoints|system]); без прав — сообщение об ограничении.
//
// Меню /info (docs/telegram.md, «Меню /info»): «Всё» · «Комнаты» · «Параметры» (· «Камеры»); подменю
// раскрываются правкой того же сообщения. Под полем ввода — постоянная клавиатура «Всё / Комнаты / Параметры»
// (Telegram показывает её без запроса к серверу). Видимость — telegramMenuService; уведомления от неё не зависят.
//
// callback_data кнопок (до 64 байт): o:<dID> · i:m | i:R | i:P | i:C (подменю) · i:a (всё) · i:r:<room> ·
// i:k:<группа: dTemp> · i:c, i:n:<номер> (кнопки прежних версий) · p:a | p:<cameraId> · v:<cameraId> (видео) ·
// a:on | a:all · c:<room>:<d|w|m|y> (график) · s:r:<room> | s:i:<room>:<sp|sy>:<item> | s:d:<±шаг> | s:b:<1|0> | s:ok | s:x · m:<режим>:<1|0>
'use strict';

const logger = require('./logger.js');
const ov = require('./objectView.js');
const rules = require('./notificationRules.js');
const modeDefs = require('./modeStore.js');

const SET_TTL_MS = 5 * 60 * 1000;
const SEC = { sp: 'setpoints', sy: 'system' };
const SEC_CODE = { setpoints: 'sp', system: 'sy' };
const CHANNEL_LABEL = { web: 'веб', telegram: 'Telegram', both: 'веб + Telegram' };
const WORDS_ALL = ['все', 'всё', 'all'];
const WORDS_ACTIVE = ['активные', 'active', 'акт'];
const WORDS_CAMERAS = ['камеры', 'камера', 'cameras', 'camera'];
// Период графика: код кнопки → слова команды, период статистики, подпись
const CHART_PERIODS = {
  d: { words: ['сутки', 'день', 'day', '24ч'], period: 'day', title: 'сутки', button: 'Сутки' },
  w: { words: ['неделя', 'неделю', 'week', '7д'], period: 'week', title: 'неделя', button: 'Неделя' },
  m: { words: ['месяц', 'month', '30д'], period: 'month', title: 'месяц', button: 'Месяц' },
  y: { words: ['год', 'year'], period: 'year', title: 'год', button: 'Год' },
};

const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mskTime = (t) => (t ? new Date(t).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) : '');
const isWord = (arg, words) => words.includes(ov.norm(arg));

// ── Короткий вид /info ────────────────────────────────────────────────
// Значение: число с запятой, логическое — «вкл» / «выкл» (как в уведомлениях, notificationRules.shortValue)
function shortEntry(entry, unit) {
  const v = entry?.value;
  if (v === null || v === undefined || v === '') return '—';
  if (ov.isBoolEntry(entry)) return ov.boolOf(v) ? 'вкл' : 'выкл';
  return rules.shortValue(v, unit);
}
// Значки, общие для разных параметров (⚡ — мощность, энергия, напряжение…): название нужно всегда
const NAMED_ICONS = new Set(['⚡', '⚙️']);

// Регулятор одной строкой: «🔥 Нагрев до 20° · ночь», «✅ В зоне · уставка 20°», «⚠️ нет данных датчиков»
const REG_WORDS = {
  temperature: { heat: ['🔥', 'Нагрев'], cool: ['❄️', 'Охлаждение'], unit: '°' },
  humidity: { heat: ['💧', 'Увлажнение'], cool: ['🌬', 'Осушение'], unit: ' %' },
};
const numRu = (v) => String(Number(Number(v).toFixed(2))).replace('.', ',');
function regulatorShort(st, withTitle) {
  const name = withTitle ? `${escapeHtml(st.title)}: ` : '';
  const say = (word) => (withTitle ? word[0].toLowerCase() + word.slice(1) : word);
  if (!st.enabled) return `🎯 ${name}${say('Выключен')}`;
  if (st.noData) return `⚠️ ${name}${say(st.setpoint ? 'Нет данных датчиков' : 'Нет уставки')}`;
  const w = REG_WORDS[st.kind] || REG_WORDS.temperature;
  const sp = st.setpoint;
  const target = sp && Number.isFinite(Number(sp.value)) ? `${numRu(sp.value)}${w.unit}` : '—';
  const why = sp?.parts?.length ? ` · ${escapeHtml(sp.parts.map((p) => String(p.what).toLowerCase()).join(', '))}` : '';
  const test = st.mode === 'test' ? ' (тест)' : '';
  const run = w[st.demand];
  return run
    ? `${run[0]} ${name}${say(run[1])} до ${target}${why}${test}`
    : `✅ ${name}${say('В зоне')} · уставка ${target}${why}${test}`;
}

// Кнопки меню; постоянная клавиатура под полем ввода — первые три
const MENU = { all: '📋 Всё', rooms: '🏠 Комнаты', params: '📊 Параметры', cameras: '📷 Камеры' };
const REPLY_KEYBOARD = {
  keyboard: [[{ text: MENU.all }, { text: MENU.rooms }, { text: MENU.params }]],
  is_persistent: true,
  resize_keyboard: true,
};
const VIEW_TTL_MS = 60 * 1000;

// Кнопки по n в ряд: [[{ text, callback_data }]]
function keyboard(buttons, perRow = 2) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow));
  return { inline_keyboard: rows };
}
const btn = (text, data) => ({ text: String(text).slice(0, 60), callback_data: String(data).slice(0, 64) });

function createTelegramCommands({
  ui,                       // { send(chatId, html, keyboard?) → { message_id }, edit(chatId, msgId, html, keyboard?), photo(chatId, jpeg, caption),
                            //   chart(chatId, png, caption, keyboard?), answer(cbId, text?) }
  readConfig,               // async (dID) → объект <dID>.json
  notificationStore,        // { list(dID), readStatus(dID) }
  cameras,                  // { list(dID, level) → [{ id, title, status }], frame(dID, cameraId) → { jpeg, timestamp, title } | null }
  executeCommand,           // async ({ dID, message }) → { ok, via, value?, error? }
  requiredLevel = () => 1,  // (request) → минимальный уровень (REQUIRED_LEVEL.post)
  modes = null,             // { getState(dID) → { active, changedAt, changedBy }, change(dID, { mode, on }, actor, 'telegram') }
  contextStore = null,      // { load(), save(data) } — выбранный объект чата
  menuSettings = { get: async () => ({ hidden: {} }) }, // telegramMenuService: что видно в меню
  clips = null,             // { record(cameraId, users) → { ok, seconds } | { ok: false, reason } } — видео по запросу
  regulation = null,        // { states(dID) → [состояние регулятора из automationService.snapshot] } — строки 🎯 в комнате
  charts = null,            // статистика (STATISTICS_ENABLED): { rooms(dID) → Map(room → [{ key, title }]),
                            //   render(dID, { keys, period, title }) → PNG } — /chart и кнопка «📈 За сутки»
  now = Date.now,
}) {
  const selected = new Map(Object.entries(contextStore?.load?.() || {})); // chatId → dID
  const pendingSet = new Map();   // chatId → { dID, room, section, key, value, messageId, expires }
  const after = new Map();        // chatId → { cmd, arg } — продолжить после выбора объекта

  const saveSelected = () => contextStore?.save?.(Object.fromEntries(selected));

  // ── Объект (dID) ───────────────────────────────────────────────────
  function objects(users) {
    const map = new Map();
    for (const u of users.filter((x) => !x.disabled)) {
      const prev = map.get(u.dID);
      if (!prev || u.permissionLevel > prev.level) map.set(u.dID, { dID: u.dID, level: u.permissionLevel, username: u.username });
    }
    return [...map.values()];
  }

  function currentObject(chatId, users) {
    const list = objects(users);
    const sel = list.find((o) => o.dID === selected.get(chatId));
    if (sel) return sel;
    return list.length === 1 ? list[0] : null;
  }

  async function askObject(chatId, users, continueWith = null) {
    const list = objects(users);
    if (!list.length) return ui.send(chatId, 'Подключённые учётные записи отключены.');
    if (continueWith) after.set(chatId, continueWith);
    const cur = selected.get(chatId);
    return ui.send(
      chatId,
      'Выберите объект (конфигурацию):',
      keyboard(list.map((o) => btn(`${o.dID === cur ? '✓ ' : ''}${o.dID}`, `o:${o.dID}`)), 2),
    );
  }

  async function selectObject(chatId, users, dID) {
    const obj = objects(users).find((o) => o.dID === dID);
    if (!obj) return ui.send(chatId, `Объект «${escapeHtml(dID)}» к этому чату не подключён. /object — список.`);
    selected.set(chatId, dID);
    saveSelected();
    pendingSet.delete(chatId);
    await ui.send(chatId, `Объект: <b>${escapeHtml(dID)}</b>`);
    const next = after.get(chatId);
    after.delete(chatId);
    if (next) return runCommand(chatId, next.cmd, next.arg, users);
    return true;
  }

  // Команда, которой нужен объект: нет выбора при нескольких — спросить и продолжить
  async function withObject(chatId, users, cmd, arg, fn) {
    const obj = currentObject(chatId, users);
    if (!obj) return askObject(chatId, users, { cmd, arg });
    return fn(obj);
  }

  // Регуляторы по комнатам (уровень 2+, как get/regulators в приложении): room → ['🔥 Нагрев до 20° · ночь'].
  // Измерение уже есть в строке датчика выше, поэтому — только что делает и до какой уставки.
  // Название регулятора — только если их в комнате несколько.
  function regulatorLines(obj) {
    const map = new Map();
    if (!regulation || obj.level < 2) return map;
    let list = [];
    try { list = regulation.states(obj.dID) || []; } catch (e) { logger.logErrorMessage(`[telegram] - регуляторы ${obj.dID}: ${e.message}`); }
    const perRoom = new Map();
    for (const st of list) perRoom.set(st.room, (perRoom.get(st.room) || 0) + 1);
    for (const st of list) {
      const line = regulatorShort(st, perRoom.get(st.room) > 1);
      if (!map.has(st.room)) map.set(st.room, []);
      map.get(st.room).push(line);
    }
    return map;
  }

  async function activeIds(dID) {
    const st = (await notificationStore.readStatus(dID)) || {};
    return new Set(Object.entries(st).filter(([, e]) => e?.status === 'ON').map(([id]) => id));
  }

  // ── Меню /info ───────────────────────────────────────────────────────
  // Первый уровень: «Всё», «Комнаты», «Параметры» (и «Камеры», если есть). Под полем ввода — постоянная
  // клавиатура с теми же тремя кнопками: Telegram хранит её у себя и показывает без запроса к серверу.
  // Подменю раскрываются правкой того же сообщения (кнопка «⬅ Назад») — новых сообщений-меню нет.
  // Что видно — настройка объекта (telegramMenuService): скрытое не показывается ни в меню, ни в ответах.
  // Структура меню объекта (комнаты, группы, камеры) кешируется на VIEW_TTL_MS; значения — всегда свежие.
  const viewCache = new Map(); // `${dID}|${level}` → { at, view }
  const keyboardShown = new Set(); // чаты, которым уже отправлена постоянная клавиатура (до перезапуска)

  async function loadView(obj, { fresh = false } = {}) {
    const key = `${obj.dID}|${obj.level}`;
    const cached = viewCache.get(key);
    if (!fresh && cached && now() - cached.at < VIEW_TTL_MS) return cached.view;
    const hidden = (await menuSettings.get(obj.dID).catch(() => null))?.hidden || {};
    const rooms = ov.visibleRooms(ov.buildRooms(await readConfig(obj.dID)), hidden);
    const hiddenCams = new Set(hidden.cameras || []);
    const view = {
      rooms,
      groups: ov.paramGroups(rooms),
      cams: cameras.list(obj.dID, obj.level).filter((c) => !hiddenCams.has(c.id)),
    };
    viewCache.set(key, { at: now(), view });
    return view;
  }

  // Настройка видимости изменилась — меню объекта строится заново
  function invalidate(dID) {
    for (const key of [...viewCache.keys()]) if (!dID || key.startsWith(`${dID}|`)) viewCache.delete(key);
  }

  // Значение коротко: «22,5 °C · уставка 21 🚨», логическое — «вкл» / «выкл»
  function itemValue(room, item, active) {
    const sp = item.setpoint ? ` · уставка ${shortEntry(item.setpoint.entry, '')}` : '';
    const alarm = active.has(`${room.key}:${item.section}:${item.key}`) ? ' 🚨' : '';
    return `${escapeHtml(shortEntry(item.entry, item.unit))}${escapeHtml(sp)}${alarm}`;
  }

  // Комната: «🌡 22,5 °C · уставка 21», «⛲ Насос вкл». Название параметра не пишем, если его значок
  // и так говорит, что это (свой значок, стандартное название, в комнате один такой), — иначе пишем.
  function roomText(room, active, regs = new Map()) {
    const icons = new Map();
    for (const i of room.items) icons.set(i.icon, (icons.get(i.icon) || 0) + 1);
    const selfEvident = (i) => Boolean(i.unit) && i.icon !== '•' && i.title === i.stdTitle && icons.get(i.icon) === 1 && !NAMED_ICONS.has(i.icon);
    return [`🏠 <b>${escapeHtml(room.title)}</b>`,
      ...room.items.map((i) => `${i.icon} ${selfEvident(i) ? '' : `${escapeHtml(i.title)} `}${itemValue(room, i, active)}`),
      ...(regs.get(room.key) || [])].join('\n');
  }

  // Группа по внутреннему ключу: строка — комната (и своё название, если оно другое)
  function groupText(group, active) {
    return [`${group.icon} <b>${escapeHtml(group.title)}</b>`, ...group.entries.map(({ room, item }) => {
      const own = item.title !== item.stdTitle ? ` · ${escapeHtml(item.title)}` : '';
      return `${escapeHtml(room.title)}${own}: ${itemValue(room, item, active)}`;
    })].join('\n');
  }

  function camerasText(cams) {
    const st = { online: '🟢', starting: '🟡', offline: '🔴' };
    return ['📷 <b>Камеры</b>', ...cams.map((c) => `${st[c.status] || '•'} ${escapeHtml(c.title)}`),
      'Кадр — 📷, видео (запись по запросу) — 🎬'].join('\n');
  }

  const back = () => btn('⬅ Назад', 'i:m');
  const menuTitle = (obj) => `Объект <b>${escapeHtml(obj.dID)}</b>. Что показать?`;

  function topKeyboard(view) {
    const buttons = [btn(MENU.all, 'i:a'), btn(MENU.rooms, 'i:R'), btn(MENU.params, 'i:P')];
    if (view.cams.length) buttons.push(btn(MENU.cameras, 'i:C'));
    return keyboard(buttons, 2);
  }

  function submenu(view, which) {
    if (which === 'R') {
      return { text: '🏠 <b>Комнаты</b> — выберите:', kb: keyboard([...view.rooms.map((r) => btn(`🏠 ${r.title}`, `i:r:${r.key}`)), back()], 2) };
    }
    if (which === 'P') {
      return { text: '📊 <b>Параметры</b> — выберите:', kb: keyboard([...view.groups.map((g) => btn(`${g.icon} ${g.title}`, `i:k:${g.id}`)), back()], 2) };
    }
    if (which === 'C') {
      const rows = view.cams.map((c) => [btn(`📷 ${c.title}`, `p:${c.id}`), btn(`🎬 ${c.title}`, `v:${c.id}`)]);
      if (view.cams.length > 1) rows.push([btn('📷 Все кадры', 'p:a')]);
      rows.push([back()]);
      return { text: camerasText(view.cams), kb: { inline_keyboard: rows } };
    }
    return null;
  }

  // Постоянная клавиатура под полем ввода — один раз на чат (после перезапуска сервера — снова один раз)
  async function ensureReplyKeyboard(chatId) {
    if (keyboardShown.has(chatId)) return;
    keyboardShown.add(chatId);
    await ui.send(chatId, `Кнопки меню — под полем ввода: ${MENU.all} · ${MENU.rooms} · ${MENU.params}`, REPLY_KEYBOARD);
  }

  async function showMenu(chatId, obj, which = null) {
    const view = await loadView(obj);
    if (!view.rooms.length && !view.cams.length) return ui.send(chatId, `Объект <b>${escapeHtml(obj.dID)}</b>: данных пока нет.`);
    const sub = which && submenu(view, which);
    return sub ? ui.send(chatId, sub.text, sub.kb) : ui.send(chatId, menuTitle(obj), topKeyboard(view));
  }

  // Раскрыть подменю в том же сообщении; не вышло (сообщение удалено) — новым сообщением
  async function openMenu(chatId, obj, which, messageId) {
    const view = await loadView(obj);
    const sub = which === 'm' ? { text: menuTitle(obj), kb: topKeyboard(view) } : submenu(view, which);
    if (!sub) return true;
    if (messageId && await ui.edit(chatId, messageId, sub.text, sub.kb)) return true;
    return ui.send(chatId, sub.text, sub.kb);
  }

  async function sendAll(chatId, obj, view) {
    const active = await activeIds(obj.dID);
    await ui.send(chatId, `📋 Объект <b>${escapeHtml(obj.dID)}</b> · ${escapeHtml(mskTime(now()))}`);
    // по сообщению на комнату — лимит Telegram 4096 символов
    const regs = regulatorLines(obj);
    const rec = await chartRooms(obj.dID);
    for (const r of view.rooms) await ui.send(chatId, roomText(r, active, regs), chartButton(rec, r));
    if (!view.cams.length) return true;
    const photos = view.cams
      .map((c) => ({ c, f: cameras.frame(obj.dID, c.id) }))
      .filter((x) => x.f)
      .map(({ c, f }) => ({ jpeg: f.jpeg, caption: `${escapeHtml(c.title)} · ${escapeHtml(mskTime(f.timestamp))}` }));
    for (let i = 0; i < photos.length; i += 10) await ui.album(chatId, photos.slice(i, i + 10));
    const sub = submenu(view, 'C');
    return ui.send(chatId, sub.text, { inline_keyboard: sub.kb.inline_keyboard.slice(0, -1) }); // без «Назад»
  }

  async function info(chatId, obj, arg) {
    if (!arg) {
      await ensureReplyKeyboard(chatId);
      return showMenu(chatId, obj);
    }
    const view = await loadView(obj, { fresh: true });
    if (!view.rooms.length && !view.cams.length) return ui.send(chatId, `Объект <b>${escapeHtml(obj.dID)}</b>: данных пока нет.`);
    if (isWord(arg, WORDS_ALL)) return sendAll(chatId, obj, view);
    if (isWord(arg, WORDS_CAMERAS)) {
      if (!view.cams.length) return ui.send(chatId, 'Камеры не настроены.');
      const sub = submenu(view, 'C');
      return ui.send(chatId, sub.text, { inline_keyboard: sub.kb.inline_keyboard.slice(0, -1) });
    }
    const active = await activeIds(obj.dID);

    const byKey = view.rooms.filter((r) => r.key === arg);
    const foundRooms = byKey.length ? byKey : ov.findRooms(view.rooms, arg);
    if (foundRooms.length) {
      const regs = regulatorLines(obj);
      const rec = await chartRooms(obj.dID);
      for (const r of foundRooms) await ui.send(chatId, roomText(r, active, regs), chartButton(rec, r));
      return true;
    }
    // Параметр: сначала группа по стандартному названию («температура»), затем своё название («улица»)
    const byStd = view.groups.filter((g) => g.id === arg || ov.norm(g.title) === ov.norm(arg));
    const groups = byStd.length ? byStd : view.groups.filter((g) => ov.matches(arg, g.title));
    if (groups.length) {
      for (const g of groups) await ui.send(chatId, groupText(g, active));
      return true;
    }
    const own = view.groups
      .map((g) => ({ ...g, entries: g.entries.filter(({ item }) => item.title !== item.stdTitle && ov.matches(arg, item.title)) }))
      .filter((g) => g.entries.length);
    if (own.length) {
      for (const g of own) await ui.send(chatId, groupText(g, active));
      return true;
    }
    return ui.send(chatId, `Не найдено: «${escapeHtml(arg)}». Отправьте /info, чтобы выбрать кнопками.`);
  }

  // Кнопка «🏠 комната» или «📊 параметр»: скрытое к этому моменту — короткий ответ, не ошибка
  async function infoRoom(chatId, obj, roomKey) {
    const view = await loadView(obj, { fresh: true });
    const room = view.rooms.find((r) => r.key === roomKey);
    if (!room) return ui.send(chatId, 'Комната скрыта в меню или удалена. /info — заново.');
    return ui.send(chatId, roomText(room, await activeIds(obj.dID), regulatorLines(obj)), chartButton(await chartRooms(obj.dID), room));
  }

  // ── /chart: график статистики ────────────────────────────────────────
  // Комнаты, у которых записываются параметры или регуляторы; статистика выключена — пусто
  async function chartRooms(dID) {
    if (!charts) return new Map();
    try {
      return await charts.rooms(dID);
    } catch (e) {
      logger.logErrorMessage(`[telegramCommands] - графики ${dID}: ${e.message}`);
      return new Map();
    }
  }

  function chartButton(rec, room) {
    return rec.get(room.key)?.length ? keyboard([btn('📈 За сутки', `c:${room.key}:d`)], 1) : undefined;
  }

  async function sendChart(chatId, obj, room, series, code) {
    const p = CHART_PERIODS[code] || CHART_PERIODS.d;
    let png;
    try {
      png = await charts.render(obj.dID, { keys: series.map((x) => x.key), period: p.period, title: `${room.title} — ${p.title}` });
    } catch (e) {
      logger.logErrorMessage(`[telegramCommands] - график ${obj.dID}/${room.key}: ${e.message}`);
      return ui.send(chatId, `📈 Не удалось построить график: ${escapeHtml(e.message)}`);
    }
    const others = Object.entries(CHART_PERIODS).filter(([c]) => c !== code).map(([c, x]) => btn(x.button, `c:${room.key}:${c}`));
    return ui.chart(chatId, png, `📈 ${room.title} — ${p.title} · ${obj.dID}`, keyboard(others, 3));
  }

  async function chart(chatId, obj, arg) {
    if (!charts) return ui.send(chatId, 'Статистика на сервере выключена (STATISTICS_ENABLED).');
    const view = await loadView(obj, { fresh: true });
    const rec = await chartRooms(obj.dID);
    const rooms = view.rooms.filter((r) => rec.get(r.key)?.length);
    if (!rooms.length) {
      return ui.send(chatId, 'Для графиков ничего не записывается. В приложении: «Статистика» → выбрать параметры, или настройки карточки.');
    }
    if (!arg) return ui.send(chatId, '📈 <b>График за сутки</b> — какая комната?', keyboard(rooms.map((r) => btn(`🏠 ${r.title}`, `c:${r.key}:d`)), 2));
    const words = arg.split(/\s+/).filter(Boolean);
    let code = 'd';
    const lastCode = Object.keys(CHART_PERIODS).find((c) => CHART_PERIODS[c].words.includes(ov.norm(words[words.length - 1])));
    if (lastCode) {
      code = lastCode;
      words.pop();
    }
    // Комната — самое длинное начало запроса, которое находит комнату; остальное — параметр
    for (let i = words.length; i >= 1; i--) {
      const byKey = rooms.filter((r) => r.key === words.slice(0, i).join(' '));
      const found = byKey.length ? byKey : ov.findRooms(rooms, words.slice(0, i).join(' '));
      if (!found.length) continue;
      const room = found[0];
      const rest = words.slice(i).join(' ');
      const all = rec.get(room.key);
      const series = rest ? all.filter((x) => ov.matches(rest, x.title)) : all;
      if (!series.length) return ui.send(chatId, `В комнате «${escapeHtml(room.title)}» не записывается «${escapeHtml(rest)}». Записываются: ${escapeHtml(all.map((x) => x.title).join(', '))}.`);
      return sendChart(chatId, obj, room, series, code);
    }
    return ui.send(chatId, `Комната «${escapeHtml(words.join(' '))}» не найдена или для неё ничего не записывается. /chart — список.`);
  }

  async function chartRoom(chatId, obj, roomKey, code) {
    if (!charts) return ui.send(chatId, 'Статистика на сервере выключена (STATISTICS_ENABLED).');
    const view = await loadView(obj, { fresh: true });
    const room = view.rooms.find((r) => r.key === roomKey);
    const series = (await chartRooms(obj.dID)).get(roomKey) || [];
    if (!room || !series.length) return ui.send(chatId, 'Для этой комнаты графиков нет. /chart — список.');
    return sendChart(chatId, obj, room, series, code);
  }

  async function infoGroup(chatId, obj, groupId) {
    const view = await loadView(obj, { fresh: true });
    const group = view.groups.find((g) => g.id === groupId || g.baseKeys.includes(groupId));
    if (!group) return ui.send(chatId, 'Параметр скрыт в меню или удалён. /info — заново.');
    return ui.send(chatId, groupText(group, await activeIds(obj.dID)));
  }

  // 🎬 — клип CLIP_SECONDS с камеры только в этот чат (motionClipService.recordOnDemand)
  async function requestVideo(chatId, obj, cameraId, users) {
    const view = await loadView(obj, { fresh: true });
    const cam = view.cams.find((c) => c.id === cameraId);
    if (!cam) return ui.send(chatId, 'Камера скрыта в меню или недоступна.');
    if (!clips) return ui.send(chatId, 'Видео по запросу на сервере недоступно.');
    const user = users.find((u) => u.dID === obj.dID && String(u.telegram?.chatId) === String(chatId)) ||
      users.find((u) => u.dID === obj.dID);
    const r = await clips.record(cam.id, [{ ...user, telegram: { ...(user?.telegram || {}), chatId } }]);
    if (!r?.ok) return ui.send(chatId, `🎬 ${escapeHtml(cam.title)}: ${escapeHtml(r?.reason || 'не удалось')}.`);
    return ui.send(chatId, `🎬 Записываю ${r.seconds} с с камеры «${escapeHtml(cam.title)}» — пришлю, как будет готово.`);
  }

  // ── /photo ───────────────────────────────────────────────────────────
  async function sendFrame(chatId, obj, cam) {
    const frame = cameras.frame(obj.dID, cam.id);
    if (!frame) return ui.send(chatId, `📷 ${escapeHtml(cam.title)}: кадра пока нет.`);
    return ui.photo(chatId, frame.jpeg, `${frame.title} · ${mskTime(frame.timestamp)} · ${obj.dID}`);
  }

  async function photo(chatId, obj, arg) {
    const { cams } = await loadView(obj, { fresh: true }); // скрытые в меню камеры — и здесь скрыты
    if (!cams.length) return ui.send(chatId, 'Камеры не настроены.');
    if (!arg) {
      if (cams.length === 1) return sendFrame(chatId, obj, cams[0]);
      return ui.send(chatId, 'Кадр какой камеры?', keyboard([btn('📷 Все', 'p:a'), ...cams.map((c) => btn(c.title, `p:${c.id}`))], 2));
    }
    const list = isWord(arg, WORDS_ALL)
      ? cams
      : cams.filter((c) => c.id === arg || ov.matches(arg, c.title));
    if (!list.length) return ui.send(chatId, `Камера «${escapeHtml(arg)}» не найдена. /photo — список.`);
    for (const c of list) await sendFrame(chatId, obj, c);
    return true;
  }

  // ── /alarm ───────────────────────────────────────────────────────────
  function windowText(item) {
    const iv = (item.intervals || []).map((x) => `${x.from}–${x.to}`).join(', ') || 'круглые сутки';
    const pr = (item.periods || []).map((p) => {
      if (p.type === 'dates') return `${p.from} — ${p.to}`;
      if (p.type === 'monthDays') return `числа ${p.days.join(', ')}`;
      return p.days.map((d) => rules.WEEKDAY_NAMES[d]).join(', ');
    }).join('; ') || 'круглый год';
    const md = (item.modes || []).map((m) => modeDefs.titleOf(m)).join(' + ');
    return `${iv}; ${pr}${md ? `; режим: ${md}` : ''}`;
  }

  // Уведомлений нет: объяснить, чей объект смотрит чат, — частая причина «в приложении есть, тут нет»
  function noNotificationsText(obj, users) {
    const others = objects(users || []).filter((o) => o.dID !== obj.dID).map((o) => o.dID);
    return [
      `Для объекта <b>${escapeHtml(obj.dID)}</b> уведомлений по условиям нет ` +
        `(чат подключён учётной записью <b>${escapeHtml(obj.username)}</b>).`,
      others.length
        ? `Чат подключён и к другим объектам: ${others.map(escapeHtml).join(', ')} — сменить: /object`
        : 'Уведомления настраиваются в приложении у параметра (🔔) под учётной записью этого объекта. ' +
          'Если в приложении вы входите под записью другого объекта — подключите её к боту (Профиль → Telegram).',
      'В Telegram приходят уведомления с каналом «Telegram» или «Веб + Telegram».',
    ].join('\n');
  }

  async function alarm(chatId, obj, arg, users) {
    if (!arg) return ui.send(chatId, 'Какие уведомления показать?', keyboard([btn('🚨 Активные', 'a:on'), btn('📋 Все', 'a:all')], 2));
    const items = (await notificationStore.list(obj.dID)) || {};
    const status = (await notificationStore.readStatus(obj.dID)) || {};

    if (isWord(arg, WORDS_ACTIVE)) {
      const act = Object.entries(status).filter(([, e]) => e?.status === 'ON')
        .sort(([, a], [, b]) => String(b.since).localeCompare(String(a.since)));
      if (!act.length) return ui.send(chatId, `✅ Активных уведомлений нет (объект <b>${escapeHtml(obj.dID)}</b>).`);
      return ui.send(chatId, [`🚨 <b>Активные</b> — ${act.length} · ${escapeHtml(obj.dID)}`,
        ...act.map(([id, e]) => {
          const it = items[id];
          if (!it || e.value === undefined) return `${escapeHtml(e.text || '')} · с ${escapeHtml(mskTime(e.since))}`;
          const { room, text } = rules.shortParts(it, { status: 'ON', value: e.value });
          return `<b>${escapeHtml(room)}</b>: ${escapeHtml(text)} · с ${escapeHtml(mskTime(e.since))}`;
        })].join('\n'));
    }
    if (isWord(arg, WORDS_ALL)) {
      const list = Object.values(items);
      if (!list.length) return ui.send(chatId, noNotificationsText(obj, users));
      const lines = list.map((it) => {
        const on = status[it.id]?.status === 'ON';
        const place = [it.roomTitle || it.group || it.room, it.title || it.item].filter(Boolean).join(' · ');
        return `${on ? '🚨' : '✅'} <b>${escapeHtml(place)}</b> ${escapeHtml(rules.conditionText(it.condition, it.unit))}\n` +
          `   контроль: ${escapeHtml(windowText(it))}\n` +
          `   канал: ${CHANNEL_LABEL[it.channel] || it.channel}${it.cameras?.length ? `, камер: ${it.cameras.length}` : ''}` +
          `${on ? `\n   активно с ${escapeHtml(mskTime(status[it.id].since))}` : ''}`;
      });
      return ui.send(chatId, [`📋 <b>Уведомления</b> · ${escapeHtml(obj.dID)}`, ...lines].join('\n\n'));
    }
    return ui.send(chatId, 'Укажите: /alarm активные или /alarm все');
  }

  // ── /set ─────────────────────────────────────────────────────────────
  const requestOf = (section) => (section === 'setpoints' ? 'setpoints' : 'system');

  function denyText(obj, request) {
    return `⛔ Недостаточно прав: изменение ${request === 'setpoints' ? 'уставок' : 'переключателей'} доступно ` +
      `с уровня ${requiredLevel(request)}, у учётной записи <b>${escapeHtml(obj.username)}</b> — уровень ${obj.level}.`;
  }

  const canChange = (obj, request) => obj.level >= requiredLevel(request);

  function decimals(step) {
    const part = String(step).split('.')[1] || '';
    return Math.min(4, part.length);
  }

  function valueText(item, v) {
    if (item.kind === 'bool') return ov.boolOf(v) ? 'ON' : 'OFF';
    return `${v}${item.unit ? ` ${item.unit}` : ''}`;
  }

  // Число из текста: «22,5» → 22.5; выход за лимиты — ошибка; округление по шагу
  function parseNumber(item, raw) {
    const n = Number(String(raw).replace(',', '.'));
    if (!Number.isFinite(n)) return { error: `«${raw}» — не число` };
    const { low, high, step } = item.limits;
    if (n < low || n > high) return { error: `значение вне диапазона ${low}–${high}${item.unit ? ` ${item.unit}` : ''}` };
    return { value: Number((Math.round(n / step) * step).toFixed(decimals(step))) };
  }

  function parseBool(raw) {
    const w = ov.norm(raw);
    if (['on', 'вкл', 'включить', '1', 'да', 'true'].includes(w)) return true;
    if (['off', 'выкл', 'выключить', '0', 'нет', 'false'].includes(w)) return false;
    return null;
  }

  function editorText(item, roomTitle, p) {
    const cur = item.kind === 'bool' ? ov.boolOf(item.entry.value) : Number(item.entry.value);
    const lines = [
      `✏️ <b>${escapeHtml(roomTitle)} · ${escapeHtml(item.title)}</b>`,
      `Сейчас: ${escapeHtml(item.entry.value === undefined || item.entry.value === null ? '—' : valueText(item, cur))}`,
      `Новое: <b>${escapeHtml(valueText(item, p.value))}</b>`,
    ];
    if (item.kind === 'number') {
      const { low, high, step } = item.limits;
      lines.push(`Диапазон ${low}–${high}${item.unit ? ` ${item.unit}` : ''}, шаг ${step}`);
      lines.push('Измените кнопками или отправьте число сообщением.');
    }
    return lines.join('\n');
  }

  function editorKeyboard(item, p) {
    const rows = [];
    if (item.kind === 'number') {
      const s = item.limits.step;
      const deltas = s < 1 ? [-1, -s, s, 1] : [-5 * s, -s, s, 5 * s];
      rows.push(deltas.map((d) => btn(`${d > 0 ? '+' : '−'}${Math.abs(d)}`, `s:d:${d}`)));
    } else {
      const on = ov.boolOf(p.value);
      rows.push([btn(`${on ? '● ' : ''}ON`, 's:b:1'), btn(`${on ? '' : '● '}OFF`, 's:b:0')]);
    }
    const changed = item.kind === 'bool'
      ? ov.boolOf(p.value) !== ov.boolOf(item.entry.value)
      : Number(p.value) !== Number(item.entry.value);
    rows.push([
      ...(changed ? [btn(`✅ Подтвердить: ${valueText(item, p.value)}`, 's:ok')] : []),
      btn('✖️ Отмена', 's:x'),
    ]);
    return { inline_keyboard: rows };
  }

  async function loadItem(dID, room, section, key) {
    const config = await readConfig(dID);
    const item = ov.settableItems(config, room).find((i) => i.section === section && i.key === key);
    const roomTitle = ov.buildRooms(config).find((r) => r.key === room)?.title
      || config?.[room]?.group || config?.[room]?.title || room;
    return { item, roomTitle };
  }

  // Открыть редактор значения; value — сразу новое значение (/set … 22.5)
  async function openEditor(chatId, obj, room, section, key, value) {
    const { item, roomTitle } = await loadItem(obj.dID, room, section, key);
    if (!item) return ui.send(chatId, 'Параметр не найден. /set — выбрать заново.');
    if (!canChange(obj, requestOf(section))) return ui.send(chatId, denyText(obj, requestOf(section)));
    const start = value !== undefined ? value
      : item.kind === 'bool' ? !ov.boolOf(item.entry.value)
        : Number.isFinite(Number(item.entry.value)) && item.entry.value !== null && item.entry.value !== '' ? Number(item.entry.value) : item.limits.low;
    const p = { dID: obj.dID, room, section, key, value: start, expires: now() + SET_TTL_MS };
    const sent = await ui.send(chatId, editorText(item, roomTitle, p), editorKeyboard(item, p));
    p.messageId = sent?.message_id;
    pendingSet.set(chatId, p);
    return true;
  }

  async function showSetRooms(chatId, obj) {
    const config = await readConfig(obj.dID);
    const rooms = ov.buildRooms(config).filter((r) => ov.settableItems(config, r.key).length);
    // Комнаты только с уставками (без датчиков) buildRooms не показывает — добавим их
    for (const key of Object.keys(config || {})) {
      if (!rooms.some((r) => r.key === key) && ov.settableItems(config, key).length) {
        rooms.push({ key, title: key === ov.COMMON_KEY ? ov.COMMON_TITLE : config[key].group || config[key].title || key });
      }
    }
    if (!rooms.length) return ui.send(chatId, 'Изменяемых параметров нет.');
    return ui.send(chatId, 'В какой комнате изменить значение?', keyboard(rooms.map((r) => btn(`🏠 ${r.title}`, `s:r:${r.key}`)), 2));
  }

  async function showSetItems(chatId, obj, room, items = null) {
    const config = await readConfig(obj.dID);
    const list = items || ov.settableItems(config, room);
    if (!list.length) return ui.send(chatId, 'В этой комнате нечего изменять.');
    return ui.send(chatId, 'Что изменить?', keyboard(list.map((i) => btn(
      `${i.title}: ${valueText(i, i.kind === 'bool' ? ov.boolOf(i.entry.value) : i.entry.value)}`,
      `s:i:${i.room}:${SEC_CODE[i.section]}:${i.key}`,
    )), 1));
  }

  async function set(chatId, obj, arg) {
    if (!canChange(obj, 'setpoints') && !canChange(obj, 'system')) return ui.send(chatId, denyText(obj, 'setpoints'));
    if (!arg) return showSetRooms(chatId, obj);

    const config = await readConfig(obj.dID);
    const words = arg.split(/\s+/);
    const last = words[words.length - 1];
    const hasValue = words.length > 1 && (Number.isFinite(Number(last.replace(',', '.'))) || parseBool(last) !== null);
    const rest = ov.norm((hasValue ? words.slice(0, -1) : words).join(' '));

    // Комната — самое длинное совпадение с началом текста, иначе первое слово
    const allRooms = Object.keys(config || {})
      .filter((k) => ov.settableItems(config, k).length)
      .map((k) => ({ key: k, title: k === ov.COMMON_KEY ? ov.COMMON_TITLE : config[k].group || config[k].title || k }));
    let room = allRooms
      .filter((r) => rest === ov.norm(r.title) || rest.startsWith(`${ov.norm(r.title)} `))
      .sort((a, b) => b.title.length - a.title.length)[0];
    let itemQuery = room ? rest.slice(ov.norm(room.title).length).trim() : '';
    if (!room) {
      const first = rest.split(' ')[0];
      const cands = allRooms.filter((r) => ov.matches(first, r.title));
      if (cands.length > 1) return ui.send(chatId, 'Уточните комнату:', keyboard(cands.map((r) => btn(`🏠 ${r.title}`, `s:r:${r.key}`)), 2));
      [room] = cands;
      itemQuery = rest.split(' ').slice(1).join(' ');
    }
    if (!room) return ui.send(chatId, `Комната не найдена в «${escapeHtml(arg)}». /set — выбрать кнопками.`);
    if (!itemQuery) return showSetItems(chatId, obj, room.key);

    const found = ov.findSettable(config, room.key, itemQuery);
    if (!found.length) return ui.send(chatId, `В комнате «${escapeHtml(room.title)}» нет «${escapeHtml(itemQuery)}». /set — выбрать кнопками.`);
    if (found.length > 1) return showSetItems(chatId, obj, room.key, found);

    const item = found[0];
    let value;
    if (hasValue) {
      if (item.kind === 'bool') {
        value = parseBool(last);
        if (value === null) return ui.send(chatId, 'Для переключателя укажите ON или OFF.');
      } else {
        const r = parseNumber(item, last);
        if (r.error) return ui.send(chatId, `❌ ${escapeHtml(r.error)}`);
        value = r.value;
      }
    }
    return openEditor(chatId, obj, room.key, item.section, item.key, value);
  }

  async function refreshEditor(chatId, p) {
    const { item, roomTitle } = await loadItem(p.dID, p.room, p.section, p.key);
    if (!item) return null;
    if (p.messageId) await ui.edit(chatId, p.messageId, editorText(item, roomTitle, p), editorKeyboard(item, p));
    return item;
  }

  async function confirmSet(chatId, users, p) {
    pendingSet.delete(chatId);
    const obj = objects(users).find((o) => o.dID === p.dID);
    const { item, roomTitle } = await loadItem(p.dID, p.room, p.section, p.key);
    const done = (html) => (p.messageId ? ui.edit(chatId, p.messageId, html) : ui.send(chatId, html));
    if (!obj || !item) return done('❌ Параметр больше недоступен.');
    const request = requestOf(p.section);
    if (!canChange(obj, request)) return done(denyText(obj, request));

    let value = p.value;
    if (item.kind === 'number') {
      const r = parseNumber(item, value);
      if (r.error) return done(`❌ ${escapeHtml(r.error)}`);
      value = r.value;
    }
    const place = `${roomTitle} · ${item.title}`;
    await done(`⏳ ${escapeHtml(place)}: записываю ${escapeHtml(valueText(item, value))}…`);

    const time = mskTime(now());
    const message = request === 'setpoints'
      ? {
        type: 'post', request, name: p.dID,
        payload: {
          room: p.room, param: `d${ov.clearKey(p.key)}${(p.key.match(/\d+$/) || [''])[0]}`, key: ov.clearKey(p.key),
          setKey: p.key, value: item.kind === 'bool' ? ov.boolInStoredForm(item.entry, value) : value, time,
        },
      }
      : {
        type: 'post', request, name: p.dID,
        payload: { room: p.room, item_name: p.key, value: ov.boolInStoredForm(item.entry, value), value_type: item.entry.type },
      };
    const old = valueText(item, item.kind === 'bool' ? ov.boolOf(item.entry.value) : item.entry.value);
    logger.logInfoMessage(
      `[telegramCommands] - /set ${p.dID} ${p.room}/${p.section}/${p.key}: ${old} → ${valueText(item, value)} ` +
      `(${obj.username}, Telegram-чат ${chatId})`
    );
    let res;
    try {
      res = await executeCommand({ dID: p.dID, message });
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    if (!res?.ok) {
      logger.logErrorMessage(`[telegramCommands] - /set ${p.dID} ${p.room}/${p.key}: ${res?.error}`);
      return done(`❌ ${escapeHtml(place)}: не удалось записать — ${escapeHtml(res?.error || 'ошибка')}`);
    }
    return done(`✅ ${escapeHtml(place)}: <b>${escapeHtml(valueText(item, value))}</b>` +
      `${res.via && res.via !== 'config' ? ' (устройство подтвердило)' : ''}`);
  }

  // ── /mode ────────────────────────────────────────────────────────────
  const WORDS_ON = ['вкл', 'включить', 'on', '1', 'да'];
  const WORDS_OFF = ['выкл', 'выключить', 'off', '0', 'нет'];

  function modesText(obj, state, note = '') {
    const lines = modeDefs.MODES.map((m) => `${state.active.includes(m.id) ? '✅' : '▫️'} ${m.icon} ${escapeHtml(m.title)}`);
    const who = state.changedBy ? `, ${escapeHtml(state.changedBy)}` : '';
    return [
      ...(note ? [note, ''] : []),
      `<b>Режимы работы</b> · ${escapeHtml(obj.dID)}`,
      ...lines,
      state.changedAt ? `🕒 изменено ${escapeHtml(mskTime(state.changedAt))}${who}` : '',
    ].filter(Boolean).join('\n');
  }

  function modesKeyboard(state) {
    return keyboard(modeDefs.MODES.map((m) => {
      const on = state.active.includes(m.id);
      return btn(`${on ? '✅' : '▫️'} ${m.title}`, `m:${m.id}:${on ? 0 : 1}`);
    }), 2);
  }

  // Режим по слову: «охрана», «охр», «guard», «все дома», «дома»
  function findMode(text) {
    const w = ov.norm(text);
    if (!w) return null;
    return modeDefs.MODES.find((m) => m.id === w || ov.norm(m.title) === w || ov.norm(m.title).split(' ').some((x) => x.startsWith(w)) || ov.norm(m.title).startsWith(w)) || null;
  }

  async function switchMode(chatId, obj, modeId, on, messageId = null) {
    if (obj.level < requiredLevel('modes')) {
      return ui.send(chatId, `⛔ Недостаточно прав: переключение режимов доступно с уровня ${requiredLevel('modes')}, ` +
        `у учётной записи <b>${escapeHtml(obj.username)}</b> — уровень ${obj.level}.`);
    }
    try {
      const res = await modes.change(obj.dID, { mode: modeId, on }, { username: obj.username, level: obj.level }, 'telegram');
      const def = modeDefs.MODES.find((m) => m.id === modeId);
      const note = res.changed ? `${def.icon} ${escapeHtml(def.title)} — ${on ? 'включён' : 'выключен'}` : 'Без изменений.';
      if (messageId) return ui.edit(chatId, messageId, modesText(obj, res.state, note), modesKeyboard(res.state));
      return ui.send(chatId, modesText(obj, res.state, note), modesKeyboard(res.state));
    } catch (e) {
      logger.logErrorMessage(`[telegramCommands] - /mode ${obj.dID}: ${e.message}`);
      return ui.send(chatId, `❌ Режим не изменён: ${escapeHtml(e.message)}`);
    }
  }

  async function mode(chatId, obj, arg) {
    if (!modes) return ui.send(chatId, 'Режимы недоступны.');
    if (!arg) {
      const state = await modes.getState(obj.dID);
      return ui.send(chatId, modesText(obj, state), obj.level >= requiredLevel('modes') ? modesKeyboard(state) : undefined);
    }
    const words = arg.split(/\s+/);
    const last = ov.norm(words.at(-1));
    const explicit = WORDS_ON.includes(last) ? true : WORDS_OFF.includes(last) ? false : null;
    const def = findMode((explicit === null ? words : words.slice(0, -1)).join(' '));
    if (!def) return ui.send(chatId, `Режим «${escapeHtml(arg)}» не найден. Режимы: ${modeDefs.MODES.map((m) => m.title).join(', ')}.`);
    const state = await modes.getState(obj.dID);
    const on = explicit === null ? !state.active.includes(def.id) : explicit;
    return switchMode(chatId, obj, def.id, on);
  }

  // ── Маршрутизация ────────────────────────────────────────────────────
  const COMMANDS = { info, photo, alarm, set, mode, chart };

  async function runCommand(chatId, cmd, arg, users) {
    if (cmd === 'object') {
      if (arg) return selectObject(chatId, users, arg);
      return askObject(chatId, users);
    }
    const fn = COMMANDS[cmd];
    if (!fn) return false;
    if (cmd !== 'set') pendingSet.delete(chatId);
    return withObject(chatId, users, cmd, arg, (obj) => fn(chatId, obj, arg, users));
  }

  // Команда: true — обработана здесь
  async function command(chatId, cmd, arg, users) {
    if (cmd !== 'object' && !COMMANDS[cmd]) return false;
    await runCommand(String(chatId), cmd, (arg || '').trim(), users);
    return true;
  }

  // Текст без команды: число / ON-OFF для открытого /set. true — обработан
  async function text(chatId, raw, users) {
    const id = String(chatId);
    // Кнопки постоянной клавиатуры
    const menuKey = { [MENU.all]: 'a', [MENU.rooms]: 'R', [MENU.params]: 'P' }[String(raw).trim()];
    if (menuKey) {
      pendingSet.delete(id);
      return withObject(id, users, 'info', menuKey === 'a' ? 'все' : '', (obj) => (menuKey === 'a'
        ? info(id, obj, 'все')
        : showMenu(id, obj, menuKey))).then(() => true);
    }
    const p = pendingSet.get(id);
    if (!p || p.expires < now()) {
      pendingSet.delete(id);
      return false;
    }
    const { item } = await loadItem(p.dID, p.room, p.section, p.key);
    if (!item) return false;
    if (item.kind === 'bool') {
      const b = parseBool(raw);
      if (b === null) return false;
      p.value = b;
    } else {
      const r = parseNumber(item, raw);
      if (r.error) {
        await ui.send(id, `❌ ${escapeHtml(r.error)}`);
        return true;
      }
      p.value = r.value;
    }
    // новое сообщение-редактор внизу чата: старое уже далеко
    const { roomTitle } = await loadItem(p.dID, p.room, p.section, p.key);
    const sent = await ui.send(id, editorText(item, roomTitle, p), editorKeyboard(item, p));
    if (p.messageId) await ui.edit(id, p.messageId, '✏️ Изменение продолжено ниже.').catch(() => {});
    p.messageId = sent?.message_id;
    p.expires = now() + SET_TTL_MS;
    return true;
  }

  async function callback(cq, users) {
    const chatId = String(cq.message?.chat?.id);
    const data = String(cq.data || '');
    const [kind, a, ...restParts] = data.split(':');
    const b = restParts.join(':');
    await ui.answer(cq.id);

    if (kind === 'o') return selectObject(chatId, users, [a, b].filter(Boolean).join(':'));
    if (kind === 'i') {
      if (a === 'a') return runCommand(chatId, 'info', 'все', users);
      if (a === 'c') return runCommand(chatId, 'info', 'камеры', users);
      return withObject(chatId, users, 'info', '', (obj) => {
        if (['m', 'R', 'P', 'C'].includes(a)) return openMenu(chatId, obj, a, cq.message?.message_id || null);
        if (a === 'r') return infoRoom(chatId, obj, b);
        if (a === 'k') return infoGroup(chatId, obj, b);
        // i:n:<номер> — кнопка прежнего меню (список по названиям): показать новое
        return ui.send(chatId, 'Меню обновлено.').then(() => showMenu(chatId, obj));
      });
    }
    if (kind === 'v') return withObject(chatId, users, 'info', '', (obj) => requestVideo(chatId, obj, [a, b].filter(Boolean).join(':'), users));
    if (kind === 'p') return runCommand(chatId, 'photo', a === 'a' ? 'все' : [a, b].filter(Boolean).join(':'), users);
    if (kind === 'a') return runCommand(chatId, 'alarm', a === 'on' ? 'активные' : 'все', users);
    if (kind === 'c') return withObject(chatId, users, 'chart', '', (obj) => chartRoom(chatId, obj, a, b));
    if (kind === 'm') {
      if (!modes || !modeDefs.MODE_IDS.includes(a)) return true;
      return withObject(chatId, users, 'mode', '', (obj) => switchMode(chatId, obj, a, b === '1', cq.message?.message_id || null));
    }
    if (kind !== 's') return true;

    return withObject(chatId, users, 'set', '', async (obj) => {
      if (a === 'r') return showSetItems(chatId, obj, b);
      if (a === 'i') {
        const [room, sec, ...key] = b.split(':');
        return openEditor(chatId, obj, room, SEC[sec], key.join(':'));
      }
      const p = pendingSet.get(chatId);
      if (!p || p.expires < now() || (cq.message?.message_id && p.messageId && cq.message.message_id !== p.messageId)) {
        pendingSet.delete(chatId);
        if (cq.message?.message_id) await ui.edit(chatId, cq.message.message_id, 'Изменение устарело. /set — начать заново.').catch(() => {});
        return true;
      }
      if (a === 'x') {
        pendingSet.delete(chatId);
        return ui.edit(chatId, p.messageId, '✖️ Изменение отменено.');
      }
      if (a === 'ok') return confirmSet(chatId, users, p);
      const { item } = await loadItem(p.dID, p.room, p.section, p.key);
      if (!item) return true;
      if (a === 'b') p.value = b === '1';
      if (a === 'd' && item.kind === 'number') {
        const { low, high, step } = item.limits;
        const next = Math.min(high, Math.max(low, Number(p.value) + Number(b)));
        p.value = Number((Math.round(next / step) * step).toFixed(decimals(step)));
      }
      p.expires = now() + SET_TTL_MS;
      return refreshEditor(chatId, p);
    });
  }

  function cancel(chatId) {
    const had = pendingSet.delete(String(chatId));
    after.delete(String(chatId));
    return had;
  }

  return { command, text, callback, cancel, currentObject, invalidate };
}

module.exports = { createTelegramCommands, keyboard, btn, MENU, REPLY_KEYBOARD, CHART_PERIODS };
