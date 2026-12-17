// Проверка настройки при запуске: что найдено и что пользователю сделать
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkStartup, format, run, EXIT_CONFIG } = require('../../services/startupCheck');
const envLoader = require('../../services/envLoader');

const GOOD = [
  'JWT_SECRET=0123456789abcdef0123456789abcdef0123',
  'DEFAULT_USER_NAME=ivan',
  'DEFAULT_USER_PASSWORD=Password-123',
  'DEFAULT_USER_DID=igumen',
  'MODBUS_ENABLED=false',
].join('\n');

function makeApp({ conf = GOOD, example = true, users = false, key = false } = {}) {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  if (conf !== null) fs.writeFileSync(path.join(app, 'conf.env'), conf);
  if (example) fs.writeFileSync(path.join(app, 'conf_example'), 'LOG_LEVEL=info\n');
  if (users || key) fs.mkdirSync(path.join(app, 'data'));
  if (users) fs.writeFileSync(path.join(app, 'data', 'users.enc'), 'x');
  if (key) fs.writeFileSync(path.join(app, 'data', 'auth.key'), 'k');
  return app;
}

const check = (app, extra = {}) => checkStartup({ cwd: app, appDir: app, env: {}, user: 'myhome', ...extra });
const text = (r) => format(r).join('\n');

describe('startupCheck', () => {
  test('всё настроено, первый запуск: без ошибок, сообщение о первом пользователе', () => {
    const r = check(makeApp());
    expect(r.fatal).toEqual([]);
    expect(r.warn).toEqual([]);
    expect(r.info.join('\n')).toContain('будет создан пользователь «ivan»');
  });

  test('нет conf.env: ошибка с командами создания', () => {
    const app = makeApp({ conf: null });
    const r = check(app);
    expect(r.fatal).toHaveLength(1);
    const t = text(r);
    expect(t).toContain('Сервер не запущен');
    expect(t).toContain(`Нет файла настроек conf.env ни в ${app}`);
    expect(t).toContain('cp conf_example conf.env && chmod 600 conf.env');
    expect(t).toContain('openssl rand -hex 32');
    expect(t).toContain('INSTALL.md');
  });

  test('conf.env ищется в текущей папке, затем в папке сервера', () => {
    const app = makeApp();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cwd-'));
    const own = makeApp();
    expect(envLoader.locateConf(other, app)).toBe(app);       // запуск из чужой папки — папка сервера
    expect(envLoader.locateConf(own, app)).toBe(own);         // своя папка с conf.env важнее (стенды, systemd)
    expect(envLoader.locateConf(other, makeApp({ conf: null }))).toBeNull();
  });

  test('run: переход в папку сервера объявляется в журнале', () => {
    const app = makeApp();
    const lines = [];
    run({
      cwd: app, appDir: app, env: {}, exit: jest.fn(), print: (l) => lines.push(l),
      load: () => ({ dir: app, file: path.join(app, 'conf.env'), startedIn: '/home/ivan', moved: true }),
    });
    expect(lines[0]).toBe(`[startup] Запуск из /home/ivan: conf.env найден в папке сервера ${app} — работаем из неё (относительные пути conf.env считаются от неё).`);
  });

  test('DATA_DIR: пустой — ошибка; файл вместо папки — ошибка; не задан — .configData', () => {
    expect(check(makeApp({ conf: `${GOOD}\nDATA_DIR=` })).fatal[0].problem).toContain('DATA_DIR задан пустым');
    const app = makeApp({ conf: `${GOOD}\nDATA_DIR=./cfg` });
    fs.writeFileSync(path.join(app, 'cfg'), 'x');
    expect(check(app).fatal[0].problem).toContain('указывает на файл');
    expect(check(makeApp()).fatal).toEqual([]);
    expect(envLoader.dataDir({})).toBe('.configData');
    expect(envLoader.dataDir({ DATA_DIR: '  ' })).toBe('.configData');
    expect(envLoader.dataDir({ DATA_DIR: '/serve/cfg' })).toBe('/serve/cfg');
  });

  test('нет conf.env, но настройки в окружении (Docker): только предупреждение', () => {
    const r = check(makeApp({ conf: null }), { env: { JWT_SECRET: 'x'.repeat(40), MODBUS_ENABLED: 'false', DEFAULT_USER_DID: 'd' } });
    expect(r.fatal).toEqual([]);
    expect(r.warn[0].problem).toContain('только из переменных окружения');
  });

  test('users.enc есть, auth.key нет: остановка, ключ не создаётся', () => {
    const app = makeApp({ users: true });
    const r = check(app);
    expect(r.fatal).toHaveLength(1);
    expect(r.fatal[0].problem).toContain('нет ключа');
    expect(text(r)).toContain('mv ');
    expect(fs.existsSync(path.join(app, 'data', 'auth.key'))).toBe(false);
    // С AUTH_MASTER_KEY файл ключа не нужен
    expect(check(app, { env: { AUTH_MASTER_KEY: 'ab'.repeat(32) } }).fatal).toEqual([]);
    // Пара на месте — всё хорошо, о первом пользователе не пишется
    const ok = check(makeApp({ users: true, key: true }));
    expect(ok.fatal).toEqual([]);
    expect(ok.info).toEqual([]);
  });

  test('JWT_SECRET: нет — предупреждение; в production — ошибка', () => {
    const conf = GOOD.replace(/JWT_SECRET=.*/, 'JWT_SECRET=');
    expect(check(makeApp({ conf })).warn[0].problem).toContain('JWT_SECRET не задан');
    expect(check(makeApp({ conf: `${conf}\nLOG_LEVEL=production` })).fatal[0].problem).toContain('JWT_SECRET');
    expect(check(makeApp({ conf: GOOD.replace(/JWT_SECRET=.*/, 'JWT_SECRET=short') })).warn[0].problem).toContain('короче 32');
  });

  test('переменная окружения важнее conf.env', () => {
    const conf = GOOD.replace(/JWT_SECRET=.*/, 'JWT_SECRET=');
    expect(check(makeApp({ conf }), { env: { JWT_SECRET: 'y'.repeat(40) } }).warn).toEqual([]);
  });

  test('службы включены без настройки: Modbus, Modbus RTU, Telegram, DEFAULT_USER_DID', () => {
    const conf = GOOD.replace('MODBUS_ENABLED=false', 'MODBUS_RTU_ENABLED=true\nTELEGRAM_ENABLED=true').replace(/DEFAULT_USER_DID=.*/, '');
    const t = text(check(makeApp({ conf })));
    expect(t).toContain('MODBUS_ENABLED=false');
    expect(t).toContain('Modbus RTU включён, но нет файла');
    expect(t).toContain('нет TELEGRAM_BOT_TOKEN');
    expect(t).toContain('DEFAULT_USER_DID не задан');
  });

  test('нет прав на каталог данных: ошибка с chown', () => {
    const app = makeApp();
    const accessSync = jest.fn(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
    const r = check(app, { fsImpl: { ...fs, accessSync } });
    expect(r.fatal.some((f) => f.fix[0] === `sudo chown -R myhome: ${app}`)).toBe(true);
  });

  test('run: при ошибке — код выхода 78, сообщение напечатано; без ошибок — продолжает', () => {
    const lines = [];
    const exit = jest.fn();
    const noLoad = () => ({ dir: null, file: null, moved: false });
    run({ cwd: makeApp({ conf: null }), appDir: os.tmpdir(), env: {}, exit, print: (l) => lines.push(l), load: noLoad });
    expect(exit).toHaveBeenCalledWith(EXIT_CONFIG);
    expect(EXIT_CONFIG).toBe(78);
    expect(lines[0]).toMatch(/^\[startup\] ✖/);
    expect(lines[0]).toContain('cp conf_example conf.env'); // один блок: проблема и команды
    const exit2 = jest.fn();
    const app = makeApp();
    run({ cwd: app, appDir: app, env: {}, exit: exit2, print: () => {}, load: noLoad });
    expect(exit2).not.toHaveBeenCalled();
  });
});
