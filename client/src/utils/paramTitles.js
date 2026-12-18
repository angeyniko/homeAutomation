// utils/paramTitles.js
// Свои названия параметров (server/docs/param-titles.md): { "<room>|<section>|<item>": title }.
// Накладываются на конфигурацию объекта: room._meta["<section>|<item>"].title — его читают плашки
// (MainBody), сценарии (scenarioModel.pointOptions) и экран уведомления. Наложение повторяется после
// каждой новой конфигурации и снимается без перезапроса: прежнее название хранится в baseTitle.

export const titleKey = (room, section, item) => `${room}|${section}|${item}`;

// config меняется на месте (состояние Vuex — в мутации)
export function overlayTitles(config, items = {}) {
  if (!config || typeof config !== 'object') return config;
  // 1. Снять прежнее наложение
  for (const room of Object.values(config)) {
    const meta = room && typeof room === 'object' ? room._meta : null;
    if (!meta) continue;
    for (const [k, m] of Object.entries(meta)) {
      if (!m?.customTitle) continue;
      const { customTitle, baseTitle, ...rest } = m; // eslint-disable-line no-unused-vars
      if (baseTitle !== undefined) rest.title = baseTitle;
      else delete rest.title;
      if (Object.keys(rest).length) meta[k] = rest;
      else delete meta[k];
    }
  }
  // 2. Наложить текущие
  for (const [key, title] of Object.entries(items || {})) {
    const [roomKey, section, item] = key.split('|');
    const room = config[roomKey];
    if (!room || typeof room !== 'object' || !title) continue;
    if (!room._meta) room._meta = {};
    const k = `${section}|${item}`;
    const prev = room._meta[k] || {};
    room._meta[k] = { ...prev, baseTitle: prev.title, title, customTitle: true };
  }
  return config;
}
