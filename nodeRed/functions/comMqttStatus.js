// Состояние «MQTT вход» (узел status). Подписки этого узла динамические и теряются, когда
// узел перезапускается (развёртывание, смена брокера) или брокер отвечает заново после сбоя.
// Подключились → снять все подписки и подписаться на топики текущей конфигурации (global nr).
// Идёт поиск устройств — к подпискам добавляются его шаблоны.
// Выход → «MQTT вход».
// @include _common

const online = Boolean(msg.status && msg.status.fill === 'green');
const was = flow.get('mqttOnline') === true;
flow.set('mqttOnline', online);
if (!online || was) return null;

const nr = global.get('nr');
if (!nr) return null; // подписки отправит «Подписки и регистрация», когда загрузится devices.json
const topics = withScanTopics(nr.topics);
node.status({ fill: 'green', shape: 'dot', text: `подключено ${new Date().toLocaleTimeString('ru-RU')}, подписок ${topics.length}` });
const out = [{ action: 'unsubscribe', topic: true }];
if (topics.length) out.push({ action: 'subscribe', topic: topics });
return [out];
