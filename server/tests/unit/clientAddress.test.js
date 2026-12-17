// Адрес клиента за обратным прокси: services/clientAddress.js и wsManager.registerConnection
const { forwardedClientIp } = require('../../services/clientAddress.js');

const req = (remote, xff) => ({ socket: { remoteAddress: remote }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });

describe('forwardedClientIp', () => {
  test('TRUST_PROXY выключен — заголовок не используется', () => {
    expect(forwardedClientIp(req('127.0.0.1', '203.0.113.7'), false)).toBeNull();
  });

  test('от прокси на этой машине — последний адрес цепочки', () => {
    expect(forwardedClientIp(req('127.0.0.1', '203.0.113.7'), true)).toBe('203.0.113.7');
    expect(forwardedClientIp(req('::ffff:127.0.0.1', '1.1.1.1, 198.51.100.4'), true)).toBe('198.51.100.4');
    expect(forwardedClientIp(req('::1', '2001:db8::5'), true)).toBe('2001:db8::5');
  });

  test('соединение не с этой машины, нет заголовка или мусор — null', () => {
    expect(forwardedClientIp(req('192.168.1.20', '203.0.113.7'), true)).toBeNull();
    expect(forwardedClientIp(req('127.0.0.1'), true)).toBeNull();
    expect(forwardedClientIp(req('127.0.0.1', 'evil<script>'), true)).toBeNull();
    expect(forwardedClientIp(null, true)).toBeNull();
  });
});

describe('wsManager.registerConnection с адресом от прокси', () => {
  test('адрес клиента — из forwardedIp, порт — сокета', () => {
    const WsManager = require('../../classes/wsManager.js');
    const mgr = typeof WsManager === 'function' ? new WsManager() : WsManager;
    const ws = { _socket: { remoteAddress: '127.0.0.1', remotePort: 51000 }, on: jest.fn(), readyState: 1 };
    const id = mgr.registerConnection(ws, 'dashboard', null, null, '203.0.113.7');
    expect(mgr.VUE_connections.get(id).meta.remoteAddress).toBe('203.0.113.7:51000');
    mgr.VUE_connections.delete(id);
    for (const t of mgr.heartbeatIntervals?.values?.() || []) clearInterval(t);
  });
});
