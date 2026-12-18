// src/utils/modes.js
// Режимы работы объекта (docs/modes.md) — список совпадает с сервером (services/modeStore.js)
// и движком Node-RED (functions/_scenario.js).
//   MODES      — id, название, значок, пояснение
//   EXCLUSIVE  — взаимоисключающие пары: включение режима выключает его пару
//   modesUsage — в каких сценариях используется режим (условие { mode } или { not: { mode } })

export const MODES = [
  { id: 'home', title: 'Все дома', icon: '🏠', hint: 'Дома кто-то есть: обычная работа, без охраны.' },
  { id: 'guard', title: 'Охрана', icon: '🛡️', hint: 'Дома никого: датчики движения и открытия — тревога.' },
  { id: 'eco', title: 'Эко', icon: '🌿', hint: 'Экономия: пониженные уставки отопления и освещения.' },
  { id: 'normal', title: 'Норма', icon: '☀️', hint: 'Обычные уставки отопления и освещения.' },
];
export const MODE_IDS = MODES.map((m) => m.id);
export const EXCLUSIVE = [['home', 'guard'], ['eco', 'normal']];

export const modeById = (id) => MODES.find((m) => m.id === id) || null;
export const modeTitle = (id) => modeById(id)?.title || id;
export const partnersOf = (id) => EXCLUSIVE.filter((pair) => pair.includes(id)).flat().filter((x) => x !== id);

// Обход условия: [{ mode, negated }] для каждого упоминания режима
function collect(node, negated, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.all) || Array.isArray(node.any)) {
    for (const x of node.all || node.any) collect(x, negated, out);
  } else if (node.not) {
    collect(node.not, !negated, out);
  } else if (typeof node.mode === 'string') {
    out.push({ mode: node.mode, negated });
  }
}

// { modeId: [{ id, title, enabled, when: 'on' | 'off' | 'both' }] } — сценарии по режимам
export function modesUsage(scenarios = []) {
  const res = Object.fromEntries(MODE_IDS.map((id) => [id, []]));
  for (const sc of scenarios) {
    if (!sc || typeof sc !== 'object') continue;
    const found = [];
    collect(sc.when, false, found);
    const byMode = {};
    for (const { mode, negated } of found) {
      if (!res[mode]) continue;
      const w = negated ? 'off' : 'on';
      byMode[mode] = byMode[mode] && byMode[mode] !== w ? 'both' : w;
    }
    for (const [mode, when] of Object.entries(byMode)) {
      res[mode].push({ id: sc.id, title: sc.title, enabled: sc.enabled !== false, when });
    }
  }
  return res;
}
