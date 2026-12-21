// Входящие с сервера (WebSocket) → разбор и маршрутизация.
// Выход 1 → «Команды сервера» (post setpoints / system — изменения из приложения и Telegram-бота);
// выход 2 → «Текст из Telegram» (message/telegramIn, на сервере пока отключено);
// выход 3 → прочее (в отладку); выход 4 → «Сценарии с сервера» (post/scenarios — полный набор,
//            post/modes — режимы работы объекта);
// выход 5 → «Правка устройств» (post/devicesEdit — редактор устройств в приложении);
// выход 6 → «Поиск устройств» (post/devicesScan — поиск новых устройств из приложения);
// выход 7 → «ИК-коды» (post/devicesIr — обучение и проверка ИК-кодов из приложения).
// Сообщения чужого dID и некорректный JSON отбрасываются.

const nr = global.get('nr');
let m = msg.payload;
if (typeof m === 'string' || Buffer.isBuffer(m)) {
  try {
    m = JSON.parse(m.toString());
  } catch (e) {
    node.warn(`сервер: некорректный JSON (${e.message})`);
    return null;
  }
}
if (!nr || !m || typeof m !== 'object' || typeof m.type !== 'string') return null;
if (m.name !== undefined && m.name !== nr.dID) return null;

const out = { topic: `${m.type}/${m.request || ''}`, payload: m };
if (m.type === 'post' && (m.request === 'setpoints' || m.request === 'system')) {
  node.status({ fill: 'blue', shape: 'dot', text: `${out.topic} ${new Date().toLocaleTimeString('ru-RU')}` });
  return [out, null, null, null, null, null, null];
}
if (m.type === 'post' && (m.request === 'scenarios' || m.request === 'modes')) return [null, null, null, out, null, null, null];
if (m.type === 'post' && m.request === 'devicesEdit') return [null, null, null, null, out, null, null];
if (m.type === 'post' && m.request === 'devicesScan') return [null, null, null, null, null, out, null];
if (m.type === 'post' && m.request === 'devicesIr') return [null, null, null, null, null, null, out];
if (m.type === 'message' && m.request === 'telegramIn') return [null, out, null, null, null, null, null];
return [null, null, out, null, null, null, null];
