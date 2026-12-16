// Таймер потока «Устройства» (раз в 5 с): опрос устройств и контроль связи.
//   poll        — запрос состояния (poll.topic, poll.payload) раз в poll.intervalSec;
//   «на связи» — только после первых данных устройства; до них — «ждём данные»;
//   timeoutSec  — нет данных дольше → «нет связи» (оповещение, connectItem = false);
//                 данные снова пошли → «связь восстановлена» (connectItem = true).
// Выход 1 → «В MQTT»; выход 2 → «В сервер» (connectItem); выход 3 → «Оповещение».
// @include _common

const nr = global.get('nr');
if (!nr) return null;
const st = getState();
const now = Date.now();
const toMqtt = [];
const toServer = [];
const toNotify = [];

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
  fill: offlineCount || waitCount ? 'yellow' : 'green',
  shape: 'dot',
  text: [`на связи: ${total - offlineCount - waitCount} из ${total}`]
    .concat(waitCount ? `ждём данные: ${waitCount}` : [], offlineCount ? `нет связи: ${offlineCount}` : []).join(', '),
});
if (!toMqtt.length && !toServer.length && !toNotify.length) return null;
return [toMqtt.length ? toMqtt : null, toServer.length ? toServer : null, toNotify.length ? toNotify : null];
