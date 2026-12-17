// Карта тегов Modbus TCP: при первом запуске копируется из образца в DATA_DIR
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

describe('modbusTCPBridge: образец карты тегов', () => {
  const saved = process.env.DATA_DIR;
  afterEach(() => {
    process.env.DATA_DIR = saved;
    jest.resetModules();
  });

  test('карты нет — копируется modbusMap.json из папки сервера; есть — не трогается', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbmap-'));
    process.env.DATA_DIR = path.join(dir, 'cfg');
    const bridge = require('../../services/modbusTCPBridge');
    bridge.init({ broadcast: () => {} });
    bridge.stop();
    const copied = path.join(dir, 'cfg', 'modbusMap.json');
    expect(fs.readFileSync(copied, 'utf8')).toBe(fs.readFileSync(path.join(__dirname, '..', '..', 'modbusMap.json'), 'utf8'));

    fs.writeFileSync(copied, '{"tags":[]}');
    bridge.init({ broadcast: () => {} });
    bridge.stop();
    expect(fs.readFileSync(copied, 'utf8')).toBe('{"tags":[]}');
  });
});
