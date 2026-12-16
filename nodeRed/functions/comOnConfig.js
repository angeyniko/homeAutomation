// Загружена конфигурация устройств → подписки MQTT и регистрация на сервере.
// Выход 1 → «MQTT вход» (динамические подписки: снять все, подписаться на топики устройств);
// выход 2 → «В сервер» (init/init_ws, если соединение уже есть).
// dID соединения сервер берёт из первого сообщения: смена dID — после переподключения
// (перезапуск потоков или Node-RED).

const topics = (msg.payload && msg.payload.topics) || [];
const mqtt = [{ action: 'unsubscribe', topic: true }];
if (topics.length) mqtt.push({ action: 'subscribe', topic: topics });
const init = flow.get('wsOnline') === true
  ? { payload: { type: 'init', request: 'init_ws', payload: { source: 'nodered' } } }
  : null;
node.status({ fill: 'green', shape: 'dot', text: `подписок ${topics.length}` });
return [mqtt, init];
