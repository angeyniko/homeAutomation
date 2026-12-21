// Новая конфигурация устройств → состояние потока «Устройства» под неё.
// Значения точек и отметки связи устройств, которые остались в devices.json, сохраняются:
// иначе после перечитывания файла датчик с редкими сообщениями (раз в 10 минут) показывал бы
// «ждём данные» до следующего сообщения. Удалённые точки и устройства забываются.
const nr = global.get('nr');
const old = flow.get('state') || {};
const keep = (obj, alive) => Object.fromEntries(Object.entries(obj || {}).filter(([k]) => alive(k)));
const point = (k) => Boolean(nr && nr.points[k]);
const device = (id) => Boolean(nr && nr.devices[id]);
const st = {
  last: keep(old.last, point),
  seen: keep(old.seen, device),
  offline: keep(old.offline, device),
  polled: keep(old.polled, device),
  safeDone: old.safeDone === true, // безопасные значения уже отправлены — не повторять после перечитывания
  startedAt: Date.now(),
};
flow.set('state', st);
const kept = Object.keys(st.last).length;
node.status({ fill: 'grey', shape: 'dot', text: `обновлено ${new Date().toLocaleTimeString('ru-RU')}, сохранено значений ${kept}` });
return null;
