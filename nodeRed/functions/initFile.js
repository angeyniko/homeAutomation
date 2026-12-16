// Путь к файлу конфигурации устройств: переменная окружения NR_DEVICES_FILE
// (settings.js → process.env или окружение службы), иначе путь по умолчанию.
msg.filename = env.get('NR_DEVICES_FILE') || '/home/webApp/nodered/devices.json';
node.status({ fill: 'blue', shape: 'dot', text: msg.filename });
return msg;
