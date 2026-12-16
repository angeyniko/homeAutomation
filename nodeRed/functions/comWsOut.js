// Единственный выход на сервер: проверка и сериализация.
// Вход: msg.payload — сообщение { type: 'init' | 'post' | 'message', request, payload }.
// name всегда ставится равным dID из конфигурации (соединение сервера привязано к одному dID).
// Без связи с сервером сообщение не отправляется: последние значения уйдут повторно
// после подключения («Переотправить всё»).

const nr = global.get('nr');
const m = msg.payload;
if (!nr || !m || typeof m !== 'object' || !['init', 'post', 'message'].includes(m.type) || !m.request) return null;

const stats = flow.get('wsStats') || { sent: 0, dropped: 0 };
if (flow.get('wsOnline') !== true) {
  stats.dropped++;
  flow.set('wsStats', stats);
  node.status({ fill: 'red', shape: 'ring', text: `нет связи, пропущено ${stats.dropped}` });
  return null;
}
stats.sent++;
flow.set('wsStats', stats);
node.status({ fill: 'green', shape: 'dot', text: `отправлено ${stats.sent}` });
return { payload: JSON.stringify({ ...m, name: nr.dID }) };
