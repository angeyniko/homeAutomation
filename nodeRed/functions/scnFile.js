// Путь к файлу сценариев: env NR_SCENARIOS_FILE, иначе scenarios.json рядом с devices.json.
// Файл — копия сценариев сервера (движок перезаписывает его, когда сервер присылает сценарии);
// пока сервер сценариев не присылал, можно править файл вручную и перечитывать кнопкой.
const devices = env.get('NR_DEVICES_FILE') || '/home/webApp/nodered/devices.json';
msg.filename = env.get('NR_SCENARIOS_FILE') || `${devices.replace(/[^/]*$/, '')}scenarios.json`;
msg.topic = 'scenarios/file';
flow.set('scnFile', msg.filename);
node.status({ fill: 'blue', shape: 'dot', text: msg.filename });
return msg;
