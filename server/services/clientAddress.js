// services/clientAddress.js
// Адрес клиента приложения (для ограничения попыток входа по IP и журнала).
// За обратным прокси (nginx, conf.env TRUST_PROXY=true) все соединения приходят с 127.0.0.1 — без этого
// ограничение по IP заблокировало бы вход сразу всем. Тогда адрес берётся из X-Forwarded-For:
// последний элемент дописал сам прокси ($proxy_add_x_forwarded_for), предыдущие мог подставить клиент.
// Заголовок принимается только от соединений с этой же машины: снаружи его не подделать.
const { isLoopback } = require('./healthMonitor.js');

function forwardedClientIp(req, trustProxy) {
  if (!trustProxy || !req || !isLoopback(req.socket?.remoteAddress)) return null;
  const list = String(req.headers?.['x-forwarded-for'] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const ip = list[list.length - 1];
  return ip && /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip.replace(/^::ffff:/, '') : null;
}

module.exports = { forwardedClientIp };
