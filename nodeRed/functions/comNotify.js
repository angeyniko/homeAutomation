// Оповещение пользователям через сервер (message/notify, rules.md «Правила для NodeRED»).
// Вход: msg.payload = { message, severity?, title?, level?, room?, item_name? } или строка — текст.
// Выход → «В сервер».

const SEVERITIES = ['info', 'ok', 'warning', 'alarm'];
const p = typeof msg.payload === 'string' ? { message: msg.payload } : (msg.payload || {});
const text = String(p.message || '').trim().slice(0, 3500);
if (!text) return null;

const payload = {
  message: text,
  severity: SEVERITIES.includes(p.severity) ? p.severity : 'info',
  level: [1, 2, 3].includes(p.level) ? p.level : 1,
};
if (p.title) payload.title = String(p.title).slice(0, 200);
if (p.room) payload.room = String(p.room).slice(0, 64);
if (p.item_name) payload.item_name = String(p.item_name).slice(0, 64);
node.status({ fill: payload.severity === 'alarm' ? 'red' : 'blue', shape: 'dot', text: text.slice(0, 40) });
return { payload: { type: 'message', request: 'notify', payload } };
