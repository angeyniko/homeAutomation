// Версии выпуска: клиент = сервер, Node-RED не новее сервера (rules.md, «Версии»; scripts/version.js);
// сверка версии Node-RED при подключении (services/versionCheck.js).
const fs = require('fs');
const path = require('path');
const { checkNodeRedVersion, compareVersions } = require('../../services/versionCheck.js');

const ROOT = path.resolve(__dirname, '../../..');
const appVersion = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p, 'package.json'), 'utf8')).appVersion;

describe('версии выпуска', () => {
  test('appVersion: клиент = сервер, Node-RED не новее сервера, формат X.X.X.X', () => {
    const v = { client: appVersion('client'), server: appVersion('server'), nodeRed: appVersion('nodeRed') };
    for (const ver of Object.values(v)) expect(ver).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(v.client).toBe(v.server);
    expect(compareVersions(v.nodeRed, v.server)).toBeLessThanOrEqual(0);
  });

  test('VERSION.md в client, server, nodeRed: таблицы совпадают с package.json (scripts/version.js)', () => {
    const { renderVersionDocs, versions } = require('../../../scripts/version.js');
    const v = versions();
    for (const p of ['client', 'server', 'nodeRed']) {
      const text = fs.readFileSync(path.join(ROOT, p, 'VERSION.md'), 'utf8');
      expect(text).toContain(`| ${v[p]} |`);
      // таблицы уже в актуальном виде: строка выпуска текущей версии есть, пересборка ничего не меняет
      expect(renderVersionDocs(text, v, '01.01.00')).toBe(text);
    }
  });

  test('версия встроена в потоки Node-RED (init_ws)', () => {
    const flows = fs.readFileSync(path.join(ROOT, 'nodeRed', 'flows.json'), 'utf8');
    expect(flows).toContain(`version: '${appVersion('nodeRed')}'`);
    expect(flows).not.toContain('@@APP_VERSION@@');
  });
});

describe('сверка версии Node-RED', () => {
  const log = () => ({ logInfoMessage: jest.fn(), logErrorMessage: jest.fn() });

  test('та же — информация; старше сервера — допустимо (информация); новее — ошибка; нет версии — ошибка', () => {
    const l = log();
    expect(checkNodeRedVersion('igumen', { version: '0.0.4.0' }, l, '0.0.4.0')).toBe('ok');
    expect(checkNodeRedVersion('igumen', { version: '0.0.3.9' }, l, '0.0.10.0')).toBe('older');
    expect(l.logErrorMessage).not.toHaveBeenCalled();
    expect(l.logInfoMessage.mock.calls[1][0]).toMatch(/допустимо/);
    expect(checkNodeRedVersion('igumen', { version: '0.0.11.0' }, l, '0.0.10.0')).toBe('mismatch');
    expect(l.logErrorMessage.mock.calls[0][0]).toMatch(/обновите сервер/);
    expect(checkNodeRedVersion('igumen', { source: 'nodered' }, l, '0.0.4.0')).toBe('unknown');
    expect(checkNodeRedVersion('igumen', undefined, l, '0.0.4.0')).toBe('unknown');
  });

  test('сравнение по числам', () => {
    expect(compareVersions('0.0.9.0', '0.0.10.0')).toBe(-1);
    expect(compareVersions('1.0.0.0', '0.9.9.9')).toBe(1);
    expect(compareVersions('0.0.4.0', '0.0.4.0')).toBe(0);
  });
});
