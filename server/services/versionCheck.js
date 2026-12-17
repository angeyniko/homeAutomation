// services/versionCheck.js
// Клиент, сервер и Node-RED выпускаются с одной версией (rules.md, «Версии»; scripts/version.js).
// Node-RED присылает свою в init_ws (payload.version): другая версия — ошибка в журнале, потоки
// нужно обновить (nodeRed/README.md, 2.3). Старые потоки версию не присылают — тоже сообщаем.
'use strict';

const { VERSION } = require('./version.js');

// -1 / 0 / 1 по числам X.X.X.X (строками сравнивать нельзя: '0.0.10.0' < '0.0.9.0')
function compareVersions(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function checkNodeRedVersion(dID, payload, log, serverVersion = VERSION) {
  const v = payload && typeof payload.version === 'string' ? payload.version.slice(0, 32) : null;
  if (!v) {
    log.logErrorMessage(`[version] - Node-RED ${dID}: версия не сообщена (потоки старше ${serverVersion}) — обновите flows.json`);
    return 'unknown';
  }
  if (v !== serverVersion) {
    log.logErrorMessage(`[version] - Node-RED ${dID}: версия потоков ${v}, сервера ${serverVersion} — версии должны совпадать, обновите ${compareVersions(v, serverVersion) < 0 ? 'flows.json' : 'сервер'}`);
    return 'mismatch';
  }
  log.logInfoMessage(`[version] - Node-RED ${dID}: версия ${v}`);
  return 'ok';
}

module.exports = { checkNodeRedVersion, compareVersions };
