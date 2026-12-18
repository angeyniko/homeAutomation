// services/versionCheck.js
// Версии (rules.md, «Версии»; scripts/version.js): при выпуске клиент и сервер получают одну версию,
// Node-RED — ту же, только если его код менялся; поэтому потоки могут быть СТАРШЕ сервера по номеру
// (вышли раньше) — это нормально. Node-RED присылает версию в init_ws (payload.version):
//   та же или старше сервера — информация; новее сервера — ошибка (сервер не обновлён);
//   не сообщена — ошибка: потоки старше системы версий, их нужно обновить (nodeRed/README.md, 2.3).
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
  const cmp = compareVersions(v, serverVersion);
  if (cmp > 0) {
    log.logErrorMessage(`[version] - Node-RED ${dID}: версия потоков ${v} новее сервера ${serverVersion} — обновите сервер`);
    return 'mismatch';
  }
  log.logInfoMessage(cmp === 0
    ? `[version] - Node-RED ${dID}: версия ${v}`
    : `[version] - Node-RED ${dID}: версия потоков ${v}, сервера ${serverVersion} (потоки не менялись с ${v} — это допустимо)`);
  return cmp === 0 ? 'ok' : 'older';
}

module.exports = { checkNodeRedVersion, compareVersions };
