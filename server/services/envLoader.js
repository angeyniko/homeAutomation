// services/envLoader.js
// Единственное место, где читается conf.env (dotenv). Остальные модули берут настройки из process.env
// после require этого модуля (его подключают logger.js и authConfig.js — они загружаются первыми).
//
// Где ищется conf.env:
//   1) в текущей папке — так запускает systemd (WorkingDirectory) и тестовые стенды со своей папкой;
//   2) иначе в папке сервера (рядом с serverapp.js) — запуск «node server/serverapp.js» из другого места.
// Найденная папка становится текущей (process.chdir): относительные пути внутри conf.env
// (DATA_DIR='./.configData', USERS_FILE=./data/users.enc, CLIP_TMP_DIR…) считаются от неё,
// а не от случайной папки, из которой запустили сервер.
// conf.env не найден — process.env не меняется; запуск останавливает startupCheck.
//
// Переменные окружения важнее conf.env (dotenv без override): systemd Environment=, Docker.
'use strict';

const fs = require('fs');
const path = require('path');

const APP_DIR = path.resolve(__dirname, '..');
const CONF_NAME = 'conf.env';
const DEFAULT_DATA_DIR = '.configData';

let state = null; // { dir, file, startedIn, moved }

function locateConf(cwd = process.cwd(), appDir = APP_DIR, fsImpl = fs) {
  if (fsImpl.existsSync(path.join(cwd, CONF_NAME))) return path.resolve(cwd);
  if (fsImpl.existsSync(path.join(appDir, CONF_NAME))) return appDir;
  return null;
}

// Загружает conf.env один раз за процесс; повторные вызовы возвращают то же состояние
function loadEnv() {
  if (state) return state;
  const startedIn = process.cwd();
  const dir = locateConf(startedIn);
  let moved = false;
  if (dir && path.resolve(dir) !== path.resolve(startedIn)) {
    process.chdir(dir);
    moved = true;
  }
  const file = dir ? path.join(dir, CONF_NAME) : null;
  if (file) {
    try {
      require('dotenv').config({ path: file, quiet: true });
    } catch {
      // нечитаемый файл (права) — подробности даст startupCheck
    }
  }
  state = { dir, file, startedIn, moved };
  return state;
}

// Каталог конфигураций: одно правило для всех модулей. Не задан — .configData.
// Задан, но пустой (DATA_DIR=) — тоже .configData здесь, а startupCheck останавливает запуск с объяснением.
function dataDir(env = process.env) {
  const v = env.DATA_DIR;
  return v && String(v).trim() ? String(v).trim() : DEFAULT_DATA_DIR;
}

// Для тестов: забыть состояние
function reset() {
  state = null;
}

module.exports = { loadEnv, locateConf, dataDir, reset, APP_DIR, CONF_NAME, DEFAULT_DATA_DIR };
