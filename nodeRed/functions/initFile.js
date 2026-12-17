// Путь к файлу конфигурации устройств: переменная окружения NR_DEVICES_FILE
// (settings.js → process.env или окружение службы), иначе путь по умолчанию.
// @include _common
msg.filename = devicesFilePath();
node.status({ fill: 'blue', shape: 'dot', text: msg.filename });
return msg;
