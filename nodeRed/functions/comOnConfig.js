// Загружена конфигурация устройств → подписки MQTT и регистрация на сервере.
// Выход 1 → «MQTT вход» (динамические подписки: снять все, подписаться на топики устройств);
// выход 2 → «В сервер» (init/init_ws и описание устройств init/devices, если соединение уже есть).
// dID соединения сервер берёт из первого сообщения: смена dID — после переподключения
// (перезапуск потоков или Node-RED).
// @include _common

const topics = withScanTopics((msg.payload && msg.payload.topics) || []);
const mqtt = [{ action: 'unsubscribe', topic: true }];
if (topics.length) mqtt.push({ action: 'subscribe', topic: topics });
const nr = global.get('nr');
const toServer = flow.get('wsOnline') === true
  ? [
    { payload: { type: 'init', request: 'init_ws', payload: { source: 'nodered', version: '@@APP_VERSION@@' } } },
    ...(nr && nr.manifest ? [{ payload: { type: 'init', request: 'devices', payload: nr.manifest } }] : []),
  ]
  : null;
node.status({ fill: 'green', shape: 'dot', text: `подписок ${topics.length}` });
return [mqtt, toServer];
