// Таймер потока «Устройства» (раз в 5 с): опрос устройств и контроль связи.
//   poll        — запрос состояния (poll.topic, poll.payload) раз в poll.intervalSec;
//   «на связи» — только после первых данных устройства; до них — «ждём данные»;
//   timeoutSec  — нет данных дольше → «нет связи» (оповещение, connectItem = false);
//                 данные снова пошли → «связь восстановлена» (connectItem = true).
//   safe        — нет связи с сервером дольше defaults.safeAfterSec (300 с; 0 — не использовать):
//                 точки с safe один раз получают безопасное значение (команда в «Команда → устройство»);
//                 связь вернулась — дальше управляет сервер, при следующей потере — снова.
// Выход 1 → «В MQTT»; выход 2 → «В сервер» (connectItem); выход 3 → «Оповещение»;
// выход 4 → «Команда → устройство» (безопасные значения).
// @include _common

const nr = global.get('nr');
if (!nr) return null;
const st = getState();
const now = Date.now();
const toMqtt = [];
const toServer = [];
const toNotify = [];
const toCommand = [];

// Связь с сервером (global serverLink от «Подключение к серверу»); до первого подключения — с запуска
const link = global.get('serverLink') || { online: false, since: st.startedAt };
if (link.online) {
  st.safeDone = false;
} else if (nr.safeAfterMs > 0 && !st.safeDone && now - Math.max(link.since, st.startedAt) >= nr.safeAfterMs) {
  st.safeDone = true;
  for (const p of Object.values(nr.points)) {
    if (p.safe === undefined) continue;
    toCommand.push({ payload: { type: 'post', request: p.request, name: nr.dID,
      payload: { room: p.room, item_name: p.item_name, setKey: p.item_name, value: p.safe, source: 'safe' } } });
  }
  if (toCommand.length) {
    node.warn(`нет связи с сервером ${Math.round(nr.safeAfterMs / 1000)} с — безопасные значения: ${toCommand.map((m) => `${m.payload.payload.item_name}=${JSON.stringify(m.payload.payload.value)}`).join(', ')}`);
  }
}

function connectPost(dev, online) {
  return {
    payload: postFor(nr, { request: 'system', room: dev.room, item_name: dev.connectItem, itemType: 'bool' }, online),
  };
}

let offlineCount = 0;
let waitCount = 0;
for (const dev of Object.values(nr.devices)) {
  if (dev.poll && now - (st.polled[dev.id] || 0) >= dev.poll.intervalMs) {
    st.polled[dev.id] = now;
    toMqtt.push({ topic: dev.poll.topic, payload: dev.poll.payload, qos: 0, retain: false });
  }

  if (dev.timeoutMs > 0) {
    const silent = now - (st.seen[dev.id] || st.startedAt) > dev.timeoutMs;
    const state = st.offline[dev.id]; // undefined — ещё не определено
    if (silent && state !== true) {
      st.offline[dev.id] = true;
      if (dev.notifyOffline) {
        toNotify.push({ payload: { severity: 'warning', title: 'Нет связи', message: `Нет связи с устройством «${dev.title}»`, room: dev.room || '' } });
      }
      if (dev.connectItem) toServer.push(connectPost(dev, false));
    } else if (!silent && st.seen[dev.id] && state !== false) {
      st.offline[dev.id] = false;
      if (state === true && dev.notifyOffline) {
        toNotify.push({ payload: { severity: 'ok', title: 'Связь восстановлена', message: `Связь с устройством «${dev.title}» восстановлена`, room: dev.room || '' } });
      }
      if (dev.connectItem) toServer.push(connectPost(dev, true));
    }
  } else if (dev.connectItem && st.seen[dev.id] && st.offline[dev.id] !== false) {
    // Без контроля связи: «на связи» после первых данных
    st.offline[dev.id] = false;
    toServer.push(connectPost(dev, true));
  }
  if (st.offline[dev.id] === true) offlineCount++;
  else if (!st.seen[dev.id]) waitCount++;
}

const total = Object.keys(nr.devices).length;
node.status({
  fill: offlineCount || waitCount || st.safeDone ? 'yellow' : 'green',
  shape: 'dot',
  text: [`на связи: ${total - offlineCount - waitCount} из ${total}`]
    .concat(waitCount ? `ждём данные: ${waitCount}` : [], offlineCount ? `нет связи: ${offlineCount}` : [],
      st.safeDone ? 'сервер недоступен — безопасные значения' : []).join(', '),
});
if (!toMqtt.length && !toServer.length && !toNotify.length && !toCommand.length) return null;
const orNull = (a) => (a.length ? a : null);
return [orNull(toMqtt), orNull(toServer), orNull(toNotify), orNull(toCommand)];
