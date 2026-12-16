// Кнопка «Состояние»: сводка по устройствам в панель отладки
// (на связи ли — или «ждём данные», если сообщений ещё не было; когда были данные, последние значения точек).
// @include _common

const nr = global.get('nr');
if (!nr) {
  msg.payload = 'конфигурация не загружена';
  return msg;
}
const st = getState();
const fmt = (ts) => (ts ? new Date(ts).toLocaleString('ru-RU') : '—');
msg.payload = Object.values(nr.devices).map((dev) => ({
  id: dev.id,
  title: dev.title,
  online: st.offline[dev.id] === true ? false : (st.seen[dev.id] ? true : 'ждём данные'),
  lastSeen: fmt(st.seen[dev.id]),
  values: Object.fromEntries(dev.points.map((k) => [nr.points[k].item_name, st.last[k] ? st.last[k].value : null])),
}));
return msg;
