// Путь к файлу сценариев: env NR_SCENARIOS_FILE, иначе scenarios.json рядом с devices.json.
// Файл — копия сценариев сервера (движок перезаписывает его, когда сервер присылает сценарии);
// пока сервер сценариев не присылал, можно править файл вручную и перечитывать кнопкой.
// @include _common
// Вторым сообщением читается файл режимов работы (modes.json рядом, или NR_MODES_FILE).
msg.filename = scenariosFilePath();
msg.topic = 'scenarios/file';
flow.set('scnFile', msg.filename);
node.status({ fill: 'blue', shape: 'dot', text: msg.filename });
return [[msg, { topic: 'modes/file', filename: modesFilePath() }]];
