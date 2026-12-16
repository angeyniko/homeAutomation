// Повторная отправка всех последних значений (после подключения к серверу:
// пока связи не было, данные не доходили). Сбрасывает отметки republish.
// Выход → «В сервер».
// @include _common

const nr = global.get('nr');
if (!nr) return null;
const st = getState();
const now = Date.now();
const out = [];
for (const [key, last] of Object.entries(st.last)) {
  const point = nr.points[key];
  if (!point) continue;
  last.ts = now;
  out.push({ payload: postFor(nr, point, last.value) });
}
for (const dev of Object.values(nr.devices)) {
  if (dev.connectItem && st.offline[dev.id] !== undefined) {
    out.push({ payload: postFor(nr, { request: 'system', room: dev.room, item_name: dev.connectItem, itemType: 'bool' }, !st.offline[dev.id]) });
  }
}
node.status({ fill: 'blue', shape: 'dot', text: `переотправлено: ${out.length}` });
return out.length ? [out] : null;
