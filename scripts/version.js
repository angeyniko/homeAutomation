#!/usr/bin/env node
// scripts/version.js — версии выпуска клиента, сервера и Node-RED (server/rules.md, «Версии»).
//
// Правило: при выпуске клиент и сервер получают ОДИНАКОВУЮ версию; Node-RED — ту же версию, только
// если в его коде были изменения с прошлого выпуска (иначе его версия остаётся прежней).
// В работе версии могут различаться: Node-RED не новее сервера.
//
//   node scripts/version.js                — показать версии
//   node scripts/version.js --check        — проверить: клиент = сервер, Node-RED не новее сервера
//                                            (код выхода 1 — нарушено)
//   node scripts/version.js 0.0.4.0        — записать версию клиенту и серверу; Node-RED — если его код
//                                            менялся с последнего тега version_* (файлы, кроме *.md),
//                                            тогда же пересобрать потоки (версия встроена в flows.json)
//   … 0.0.4.0 --nodered | --no-nodered     — Node-RED принудительно обновить / не трогать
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

// -1 / 0 / 1 по числам (строками нельзя: '0.0.10.0' < '0.0.9.0')
function compare(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 4; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  return 0;
}

// Проверка правила; возвращает список нарушений
function problems(v) {
  const out = [];
  for (const p of PARTS) if (!RE.test(v[p] || '')) out.push(`${p}: версия «${v[p]}» не в формате X.X.X.X`);
  if (out.length) return out;
  if (v.client !== v.server) out.push(`клиент ${v.client} и сервер ${v.server} должны совпадать`);
  if (compare(v.nodeRed, v.server) > 0) out.push(`Node-RED ${v.nodeRed} новее сервера ${v.server}`);
  return out;
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

// Менялся ли код Node-RED с последнего выпуска (документация *.md не считается)
function nodeRedChanged() {
  let tag;
  try {
    tag = git('describe', '--tags', '--abbrev=0', '--match', 'version_*');
  } catch {
    return { changed: true, tag: null, files: [] }; // выпусков ещё не было
  }
  const files = git('diff', '--name-only', `${tag}`, '--', 'nodeRed')
    .split('\n').filter(Boolean)
    .filter((f) => !f.endsWith('.md') && f !== 'nodeRed/package.json');
  return { changed: files.length > 0, tag, files };
}

const args = process.argv.slice(2);
const arg = args.find((a) => !a.startsWith('--'));

if (!arg) {
  const v = versions();
  for (const [p, ver] of Object.entries(v)) console.log(`${p.padEnd(8)} ${ver}`);
  if (args.includes('--check')) {
    const bad = problems(v);
    if (bad.length) {
      bad.forEach((b) => console.log(`✖ ${b}`));
      console.log('исправьте: node scripts/version.js X.X.X.X');
      process.exit(1);
    }
    console.log(v.nodeRed === v.server
      ? 'версии совпадают'
      : `клиент и сервер совпадают; Node-RED ${v.nodeRed} — без изменений с выпуска своей версии`);
  }
  process.exit(0);
}

if (!RE.test(arg)) {
  console.error(`версия — X.X.X.X, получено «${arg}»`);
  process.exit(1);
}

let withNodeRed;
if (args.includes('--nodered')) withNodeRed = true;
else if (args.includes('--no-nodered')) withNodeRed = false;
else {
  const nr = nodeRedChanged();
  withNodeRed = nr.changed;
  console.log(nr.changed
    ? `Node-RED: код менялся с ${nr.tag || 'начала'} (${nr.files.slice(0, 5).join(', ')}${nr.files.length > 5 ? ', …' : ''}) — версия обновляется`
    : `Node-RED: код не менялся с ${nr.tag} — версия остаётся ${read('nodeRed').appVersion}`);
}

const targets = withNodeRed ? PARTS : ['client', 'server'];
for (const p of targets) {
  const text = fs.readFileSync(file(p), 'utf8');
  // Только значение appVersion: остальной файл (порядок ключей, отступы) не трогаем
  const next = text.replace(/("appVersion"\s*:\s*")[^"]*(")/, `$1${arg}$2`);
  if (next === text && !text.includes(`"appVersion": "${arg}"`)) {
    console.error(`${p}/package.json: нет поля appVersion`);
    process.exit(1);
  }
  fs.writeFileSync(file(p), next);
}
if (withNodeRed) {
  execFileSync(process.execPath, [path.join(ROOT, 'nodeRed', 'build.js')], { cwd: path.join(ROOT, 'nodeRed'), stdio: 'inherit' });
}
const bad = problems(versions());
if (bad.length) {
  bad.forEach((b) => console.error(`✖ ${b}`));
  process.exit(1);
}
console.log(`версия ${arg}: ${targets.join(', ')}; тег выпуска — version_${arg.replace(/\./g, '_')}`);
