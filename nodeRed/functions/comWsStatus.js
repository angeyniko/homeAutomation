// Состояние соединения с сервером (узел status на «WS сервер»).
// Подключились → init/init_ws (без него сервер не присылает команды), описание устройств
// init/devices и «Переотправить всё».
// global serverLink { online, since } — для безопасных значений (поток «Устройства», devTick).
// Выход 1 → «В сервер»; выход 2 → «Переотправить всё» (поток «Устройства»).

const online = Boolean(msg.status && msg.status.fill === 'green');
const was = flow.get('wsOnline') === true;
flow.set('wsOnline', online);
if (online !== was || !global.get('serverLink')) global.set('serverLink', { online, since: Date.now() });
if (!online || was) return null;

const nr = global.get('nr');
if (!nr) return null; // init_ws отправит «Новая конфигурация», когда файл загрузится
return [
  [
    { payload: { type: 'init', request: 'init_ws', payload: { source: 'nodered', version: '@@APP_VERSION@@' } } },
    ...(nr.manifest ? [{ payload: { type: 'init', request: 'devices', payload: nr.manifest } }] : []),
  ],
  { topic: 'resend' },
];
