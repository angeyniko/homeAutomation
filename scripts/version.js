#!/usr/bin/env node
// scripts/version.js — единая версия выпуска клиента, сервера и Node-RED (server/rules.md, «Версии»).
//
//   node scripts/version.js            — показать версии
//   node scripts/version.js --check    — проверить, что версии совпадают (код выхода 1 — нет)
//   node scripts/version.js 0.0.4.0    — записать версию во все три package.json (appVersion)
//                                        и пересобрать потоки Node-RED (версия встроена в flows.json)
//
// Номер — X.X.X.X; тег выпуска в git — version_X_X_X_X.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PARTS = ['client', 'server', 'nodeRed'];
const RE = /^\d+\.\d+\.\d+\.\d+$/;
const file = (p) => path.join(ROOT, p, 'package.json');
const read = (p) => JSON.parse(fs.readFileSync(file(p), 'utf8'));
const versions = () => Object.fromEntries(PARTS.map((p) => [p, read(p).appVersion]));

const arg = process.argv[2];
if (!arg || arg === '--check') {
  const v = versions();
  for (const [p, ver] of Object.entries(v)) console.log(`${p.padEnd(8)} ${ver}`);
  const same = new Set(Object.values(v)).size === 1 && RE.test(Object.values(v)[0]);
  if (arg === '--check') {
    console.log(same ? 'версии совпадают' : 'версии различаются — node scripts/version.js X.X.X.X');
    process.exit(same ? 0 : 1);
  }
  process.exit(0);
}

if (!RE.test(arg)) {
  console.error(`версия — X.X.X.X, получено «${arg}»`);
  process.exit(1);
}
for (const p of PARTS) {
  const text = fs.readFileSync(file(p), 'utf8');
  // Только значение appVersion: остальной файл (порядок ключей, отступы) не трогаем
  const next = text.replace(/("appVersion"\s*:\s*")[^"]*(")/, `$1${arg}$2`);
  if (next === text && !text.includes(`"appVersion": "${arg}"`)) {
    console.error(`${p}/package.json: нет поля appVersion`);
    process.exit(1);
  }
  fs.writeFileSync(file(p), next);
}
execFileSync(process.execPath, [path.join(ROOT, 'nodeRed', 'build.js')], { cwd: path.join(ROOT, 'nodeRed'), stdio: 'inherit' });
console.log(`версия ${arg}: client, server, nodeRed; тег выпуска — version_${arg.replace(/\./g, '_')}`);
