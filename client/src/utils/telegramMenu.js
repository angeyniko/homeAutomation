// utils/telegramMenu.js
// Модель экрана «Telegram-бот» (TelegramMenu.vue): что из конфигурации объекта попадает в меню бота.
// Повторяет сервер (server/services/objectView.js: buildRooms, paramGroups): комнаты roomNN и «Общие настройки»,
// параметры разделов sensors и system; группа — по стандартному названию ключа (свои названия на неё не влияют),
// у группы — базовые ключи (dTemp; dPower и dEnergy — одна группа «Потребление»).

export const ROOM_KEY_RE = /^room\d+$/;
export const COMMON_KEY = 'common';
export const COMMON_TITLE = 'Общие настройки';
const SECTIONS = ['sensors', 'system'];

export const baseKey = (key) => String(key || '').replace(/\d+$/, '');
export const itemKey = (room, section, item) => `${room}|${section}|${item}`;

// stdTitle(key) — стандартное название (sortParams.getSensorTitle)
export function buildMenuModel(config, stdTitle) {
  const rooms = [];
  const groups = new Map();
  const keys = Object.keys(config || {})
    .filter((k) => ROOM_KEY_RE.test(k) || k === COMMON_KEY)
    .sort((a, b) => (a === COMMON_KEY) - (b === COMMON_KEY) || a.localeCompare(b, 'en', { numeric: true }));
  for (const key of keys) {
    const room = config[key];
    if (!room || typeof room !== 'object') continue;
    const items = [];
    for (const section of SECTIONS) {
      for (const k of Object.keys(room[section] || {})) {
        const std = stdTitle(k);
        const title = room._meta?.[`${section}|${k}`]?.title || std;
        const bk = baseKey(k);
        items.push({ key: itemKey(key, section, k), title, std, baseKey: bk });
        if (!groups.has(std)) groups.set(std, { title: std, baseKeys: [] });
        if (!groups.get(std).baseKeys.includes(bk)) groups.get(std).baseKeys.push(bk);
      }
    }
    if (items.length) rooms.push({ key, title: key === COMMON_KEY ? COMMON_TITLE : room.group || room.title || key, items });
  }
  return { rooms, groups: [...groups.values()] };
}

export const emptyHidden = () => ({ rooms: [], groups: [], items: [], cameras: [] });

// Скрытое — в одном порядке, без повторов: сравнение «есть ли изменения» и запись на сервер
export function normalizeHidden(h = {}) {
  const out = emptyHidden();
  for (const k of Object.keys(out)) out[k] = [...new Set(Array.isArray(h[k]) ? h[k] : [])].sort();
  return out;
}
