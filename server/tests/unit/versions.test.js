// Версии выпуска: клиент, сервер и Node-RED совпадают (rules.md, «Версии»; scripts/version.js);
// сверка версии Node-RED при подключении (services/versionCheck.js).
const fs = require('fs');
const path = require('path');
const { checkNodeRedVersion, compareVersions } = require('../../services/versionCheck.js');

const ROOT = path.resolve(__dirname, '../../..');
const appVersion = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p, 'package.json'), 'utf8')).appVersion;

describe('версии выпуска', () => {
  test('appVersion клиента, сервера и Node-RED совпадают, формат X.X.X.X', () => {
    const v = { client: appVersion('client'), server: appVersion('server'), nodeRed: appVersion('nodeRed') };
    expect(v.server).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(v).toEqual({ client: v.server, server: v.server, nodeRed: v.server });
  });

  test('версия встроена в потоки Node-RED (init_ws)', () => {
    const flows = fs.readFileSync(path.join(ROOT, 'nodeRed', 'flows.json'), 'utf8');
    expect(flows).toContain(`version: '${appVersion('nodeRed')}'`);
    expect(flows).not.toContain('@@APP_VERSION@@');
  });
});

describe('сверка версии Node-RED', () => {
  const log = () => ({ logInfoMessage: jest.fn(), logErrorMessage: jest.fn() });

  test('совпадает — информация; другая — ошибка с подсказкой, что обновить; нет версии — ошибка', () => {
    const l = log();
    expect(checkNodeRedVersion('igumen', { version: '0.0.4.0' }, l, '0.0.4.0')).toBe('ok');
    expect(l.logErrorMessage).not.toHaveBeenCalled();
    expect(checkNodeRedVersion('igumen', { version: '0.0.3.9' }, l, '0.0.10.0')).toBe('mismatch');
    expect(l.logErrorMessage.mock.calls[0][0]).toMatch(/обновите flows\.json/);
    expect(checkNodeRedVersion('igumen', { version: '0.0.11.0' }, l, '0.0.10.0')).toBe('mismatch');
    expect(l.logErrorMessage.mock.calls[1][0]).toMatch(/обновите сервер/);
    expect(checkNodeRedVersion('igumen', { source: 'nodered' }, l, '0.0.4.0')).toBe('unknown');
    expect(checkNodeRedVersion('igumen', undefined, l, '0.0.4.0')).toBe('unknown');
  });

  test('сравнение по числам', () => {
    expect(compareVersions('0.0.9.0', '0.0.10.0')).toBe(-1);
    expect(compareVersions('1.0.0.0', '0.9.9.9')).toBe(1);
    expect(compareVersions('0.0.4.0', '0.0.4.0')).toBe(0);
  });
});
