// Подключение к MQTT-брокеру из переменных окружения (settings.js или служба systemd):
//   NR_MQTT_HOST (по умолчанию 127.0.0.1), NR_MQTT_PORT (1883), NR_MQTT_USER, NR_MQTT_PASSWORD,
//   NR_MQTT_CLIENTID (необязательно).
// Узел брокера сам не подключается (autoConnect: false): адрес и логин приходят командой connect
// узлу «MQTT вход», она меняет общий узел брокера — «MQTT выход» работает через то же подключение.
// Повторный импорт flows.json поэтому ничего не сбрасывает. Логин не задан в окружении — берётся
// из вкладки «Безопасность» узла брокера (если его там ввели).
// Выход → «MQTT вход».

const host = String(env.get('NR_MQTT_HOST') || '127.0.0.1').trim();
const port = Number(env.get('NR_MQTT_PORT') || 1883);
const user = env.get('NR_MQTT_USER');
const password = env.get('NR_MQTT_PASSWORD');
const clientid = env.get('NR_MQTT_CLIENTID');

if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
  node.status({ fill: 'red', shape: 'ring', text: 'неверный NR_MQTT_HOST / NR_MQTT_PORT' });
  node.error(`MQTT: неверный адрес ${host}:${env.get('NR_MQTT_PORT')}`);
  return null;
}
const broker = { broker: host, port, force: true }; // force — переподключиться, если уже подключены
if (user) broker.username = String(user);
if (password !== undefined && password !== '') broker.password = String(password);
if (clientid) broker.clientid = String(clientid);

node.status({ fill: 'blue', shape: 'dot', text: `${host}:${port}${user ? `, ${user}` : ', без логина из окружения'}` });
return { action: 'connect', broker };
