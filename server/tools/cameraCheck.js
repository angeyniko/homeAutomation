#!/usr/bin/env node
// tools/cameraCheck.js
//
// Диагностика камеры Hikvision / HiWatch по ISAPI с машины сервера — удобно, когда к объекту есть только
// терминал. Проверяет всё, из-за чего камера может не присылать события движения (docs/camera-setup.md):
//   сервер тревог (IP совпадает с адресами этой машины, URL, токен = CAMERA_EVENT_TOKEN, порт = SERVER_PORT),
//   детектор движения включён, область (gridMap) не пустая, «Уведомить центр наблюдения» (center),
//   расписание детектора, часы камеры (режим, пояс, расхождение с сервером), кодек основного потока.
//
// Запуск (из папки сервера, где conf.env):
//   node tools/cameraCheck.js cam01 [--host 192.168.1.64] [--http-port 80] [--user admin] [--timeout 8]
// Адрес, логин и пароль берутся из source камеры в cameras.json (rtsp://логин:пароль@IP:554/…).
// Другой логин для ISAPI: --user и пароль в переменной окружения CAMERA_PASSWORD (в командной строке не виден).
// Пароль и токен в вывод не попадают. Код выхода: 0 — всё в порядке, 1 — есть ошибки, 2 — не удалось проверить.
'use strict';

const crypto = require('crypto');
const os = require('os');

const OK = '✅';
const WARN = '⚠️ ';
const FAIL = '❌';

function parseArgs(argv) {
  const opts = { cameraId: '', host: '', httpPort: 80, user: '', timeoutSec: 8 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--host') opts.host = argv[++i];
    else if (a === '--http-port') opts.httpPort = Number(argv[++i]);
    else if (a === '--user') opts.user = argv[++i];
    else if (a === '--timeout') opts.timeoutSec = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (!a.startsWith('--') && !opts.cameraId) opts.cameraId = a;
  }
  return opts;
}

// rtsp://логин:пароль@IP:554/путь → { host, user, password }
function parseSource(source) {
  try {
    const u = new URL(String(source));
    if (!/^rtsps?:$/.test(u.protocol)) return null;
    return { host: u.hostname, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
  } catch {
    return null;
  }
}

// ── Digest-аутентификация (RFC 2617, MD5, qop=auth — как у Hikvision) ─────
function parseChallenge(header) {
  const h = String(header || '');
  if (!/^\s*digest\s/i.test(h)) return null;
  const out = {};
  for (const m of h.replace(/^\s*digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) out[m[1].toLowerCase()] = m[2] ?? m[3];
  return out.nonce ? out : null;
}

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

function digestAuthorization({ user, password, method, uri, challenge, nc = 1, cnonce = crypto.randomBytes(8).toString('hex') }) {
  const ha1 = md5(`${user}:${challenge.realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = (challenge.qop || '').split(',').map((s) => s.trim()).includes('auth') ? 'auth' : '';
  const ncHex = String(nc).padStart(8, '0');
  const response = qop ? md5(`${ha1}:${challenge.nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${challenge.nonce}:${ha2}`);
  const parts = [`username="${user}"`, `realm="${challenge.realm}"`, `nonce="${challenge.nonce}"`, `uri="${uri}"`, `response="${response}"`];
  if (challenge.algorithm) parts.push(`algorithm=${challenge.algorithm}`);
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`);
  if (qop) parts.push(`qop=${qop}`, `nc=${ncHex}`, `cnonce="${cnonce}"`);
  return `Digest ${parts.join(', ')}`;
}

function createIsapiClient({ host, port = 80, user, password, timeoutSec = 8, fetchImpl = fetch }) {
  const base = `http://${host}${port === 80 ? '' : `:${port}`}`;
  let challenge = null;
  let nc = 0;
  return async function get(uri) {
    const signal = AbortSignal.timeout(timeoutSec * 1000);
    const headers = challenge ? { Authorization: digestAuthorization({ user, password, method: 'GET', uri, challenge, nc: ++nc }) } : {};
    let res = await fetchImpl(base + uri, { headers, signal });
    if (res.status === 401) {
      await res.text().catch(() => '');
      challenge = parseChallenge(res.headers.get('www-authenticate'));
      if (!challenge) throw new Error('камера требует вход, но не предлагает Digest');
      nc = 0;
      res = await fetchImpl(base + uri, { headers: { Authorization: digestAuthorization({ user, password, method: 'GET', uri, challenge, nc: ++nc }) }, signal });
      if (res.status === 401) throw Object.assign(new Error('неверный логин или пароль камеры (401)'), { fatal: true });
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}${tag(text, 'subStatusCode') ? ` (${tag(text, 'subStatusCode')})` : ''}`);
    return text;
  };
}

// ── Разбор XML ISAPI (без зависимостей: нужны отдельные теги) ─────────────
function tag(xml, name) {
  const m = String(xml || '').match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : '';
}
function blocks(xml, name) {
  return [...String(xml || '').matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1]);
}

const mask = (token) => (token ? `${token.slice(0, 2)}***${token.slice(-2)}` : '—');

// IPv4-адреса этой машины
function localAddresses(ifaces = os.networkInterfaces()) {
  return Object.values(ifaces).flat().filter((a) => a && (a.family === 'IPv4' || a.family === 4)).map((a) => a.address);
}

// Каждая проверка — { level: 'ok' | 'warn' | 'fail', title, text }
function checkHttpHosts(xml, { cameraId, token, serverPort, addresses }) {
  const hosts = blocks(xml, 'HttpHostNotification');
  if (!hosts.length) return [{ level: 'fail', title: 'Сервер тревог', text: 'не задан (Событие → Настройка сигнала тревоги → Сервер сигналов тревоги)' }];
  const out = [];
  hosts.forEach((h, i) => {
    const ip = tag(h, 'ipAddress') || tag(h, 'hostName');
    const url = tag(h, 'url');
    const port = Number(tag(h, 'portNo')) || 80;
    const proto = tag(h, 'protocolType') || 'HTTP';
    const title = `Сервер тревог${hosts.length > 1 ? ` #${i + 1}` : ''}`;
    if (!ip || ip === '0.0.0.0') {
      out.push({ level: hosts.length > 1 ? 'warn' : 'fail', title, text: 'адрес не задан' });
      return;
    }
    const m = url.match(/^\/camera-events\/([^/?#]+)\/([^/?#]+)\/?$/);
    const urlText = m ? `/camera-events/${mask(m[1])}/${m[2]}` : url || '—';
    const problems = [];
    if (!addresses.includes(ip)) problems.push(`IP ${ip} не совпадает с адресами сервера (${addresses.join(', ') || 'нет'})`);
    if (!m) problems.push(`URL «${urlText}» — нужен /camera-events/<токен>/${cameraId}`);
    else {
      if (token && m[1] !== token) problems.push('токен в URL не совпадает с CAMERA_EVENT_TOKEN');
      if (!token) problems.push('CAMERA_EVENT_TOKEN на сервере не задан — приём событий выключен');
      if (m[2] !== cameraId) problems.push(`в URL камера «${m[2]}», а проверяется «${cameraId}» — видео будет из source «${m[2]}»`);
    }
    if (port !== serverPort) problems.push(`порт ${port}, а SERVER_PORT ${serverPort}`);
    if (proto.toUpperCase() !== 'HTTP') problems.push(`протокол ${proto} — нужен HTTP`);
    out.push({ level: problems.length ? 'fail' : 'ok', title, text: problems.length ? problems.join('; ') : `${ip}:${port} ${urlText}` });
  });
  return out;
}

function checkMotion(xml) {
  const out = [];
  const enabled = tag(xml, 'enabled') === 'true';
  out.push({ level: enabled ? 'ok' : 'fail', title: 'Детектор движения', text: enabled ? 'включён' : 'выключен (Событие → Обнаружение движения → Включить)' });
  const grid = tag(xml, 'gridMap');
  if (!grid) {
    out.push({ level: 'warn', title: 'Область детектора', text: 'gridMap нет в ответе — проверьте в iVMS-4200' });
  } else {
    const bits = [...grid.replace(/[^0-9a-f]/gi, '')].reduce((n, c) => n + parseInt(c, 16).toString(2).replace(/0/g, '').length, 0);
    const total = (Number(tag(xml, 'columnGranularity')) || 22) * (Number(tag(xml, 'rowGranularity')) || 18);
    out.push(bits
      ? { level: 'ok', title: 'Область детектора', text: `${bits} из ${total} клеток` }
      : { level: 'fail', title: 'Область детектора', text: 'ПУСТАЯ — камера не создаёт событий (docs/camera-setup.md, раздел 3: gridMap fffffc×18)' });
  }
  const sens = tag(xml, 'sensitivityLevel');
  const target = tag(xml, 'targetType');
  if (sens || target) {
    out.push({ level: 'ok', title: 'Чувствительность', text: [sens && `${sens}`, target && `цели: ${target}`].filter(Boolean).join(', ') });
  }
  return out;
}

function checkTrigger(xml) {
  const methods = blocks(xml, 'notificationMethod');
  const center = methods.includes('center');
  return [{
    level: center ? 'ok' : 'fail', title: '«Уведомить центр наблюдения»',
    text: center ? `включено (${methods.join(', ')})` : `выключено${methods.length ? ` (сейчас: ${methods.join(', ')})` : ''} — без него камера не шлёт событие на сервер`,
  }];
}

function checkSchedule(xml) {
  const blocksList = blocks(xml, 'TimeBlock');
  if (!blocksList.length) return [{ level: 'fail', title: 'Расписание детектора', text: 'пустое — детектор не работает ни в какое время' }];
  const days = new Set(blocksList.map((b) => tag(b, 'dayOfWeek')).filter(Boolean));
  const full = blocksList.filter((b) => /^00:00(:00)?$/.test(tag(b, 'beginTime')) && /^24:00(:00)?$/.test(tag(b, 'endTime'))).length;
  return [{
    level: days.size >= 7 ? 'ok' : 'warn', title: 'Расписание детектора',
    text: `${days.size} дн. из 7${full >= 7 ? ', круглосуточно' : `, интервалов ${blocksList.length}`}`,
  }];
}

function checkTime(xml, serverNow = Date.now()) {
  const local = tag(xml, 'localTime');
  const mode = tag(xml, 'timeMode');
  const zone = tag(xml, 'timeZone');
  const t = Date.parse(local);
  const out = [];
  if (!Number.isFinite(t)) {
    out.push({ level: 'warn', title: 'Часы камеры', text: `не разобрать время «${local || '—'}»` });
  } else {
    const diff = Math.round((t - serverNow) / 1000);
    const year = new Date(t).getUTCFullYear();
    const bad = year < 2020 || Math.abs(diff) > 300;
    out.push({
      level: bad ? 'fail' : Math.abs(diff) > 30 ? 'warn' : 'ok', title: 'Часы камеры',
      text: `${local}, расхождение с сервером ${diff > 0 ? '+' : ''}${diff} с${year < 2020 ? ' — часы не выставлены (кадр с 1970 годом, расписание по неверным часам)' : ''}`,
    });
  }
  out.push({
    level: mode === 'NTP' ? 'ok' : 'warn', title: 'Синхронизация времени',
    text: `${mode || '—'}${zone ? `, пояс ${zone}${zone === 'CST-3:00:00' ? ' (Москва)' : ''}` : ''}${mode === 'NTP' ? '' : ' — включите NTP (docs/camera-setup.md, раздел 3а)'}`,
  });
  return out;
}

function checkStream(xml) {
  const codec = tag(xml, 'videoCodecType');
  const w = tag(xml, 'videoResolutionWidth');
  const h = tag(xml, 'videoResolutionHeight');
  if (!codec) return [{ level: 'warn', title: 'Основной поток (101)', text: 'кодек не определён' }];
  const h264 = /^H\.?264/i.test(codec);
  return [{
    level: h264 ? 'ok' : 'warn', title: 'Основной поток (101)',
    text: `${codec}${w && h ? ` ${w}×${h}` : ''}${h264 ? '' : ' — Telegram играет только H.264: смените кодек или CLIP_TRANSCODE=true'}`,
  }];
}

const CHECKS = [
  ['/ISAPI/Event/notification/httpHosts', checkHttpHosts, 'Сервер тревог'],
  ['/ISAPI/System/Video/inputs/channels/1/motionDetection', checkMotion, 'Детектор движения'],
  ['/ISAPI/Event/triggers/VMD-1', checkTrigger, '«Уведомить центр наблюдения»'],
  ['/ISAPI/Event/schedules/motionDetections/VMD_video1', checkSchedule, 'Расписание детектора'],
  ['/ISAPI/System/time', checkTime, 'Часы камеры'],
  ['/ISAPI/Streaming/channels/101', checkStream, 'Основной поток (101)'],
];

async function runChecks({ get, cameraId, token, serverPort, addresses, now = Date.now }) {
  const results = [];
  for (const [uri, check, title] of CHECKS) {
    try {
      const xml = await get(uri);
      const ctx = { cameraId, token, serverPort, addresses };
      results.push(...(check === checkTime ? check(xml, now()) : check(xml, ctx)));
    } catch (e) {
      const why = e.name === 'TimeoutError' ? 'камера не ответила' : `${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`;
      results.push({ level: e.fatal ? 'fail' : 'warn', title, text: `не прочитано: ${why}`, fatal: e.fatal });
      if (e.fatal || e.name === 'TimeoutError' || /ECONNREFUSED|EHOSTUNREACH|fetch failed/.test(`${e.message} ${e.cause?.code || ''}`)) {
        results.push({ level: 'fail', title: 'Остановлено', text: 'дальше проверять нет смысла — нет связи с камерой или неверный логин', fatal: true });
        break;
      }
    }
  }
  return results;
}

function formatResults(results) {
  const icon = { ok: OK, warn: WARN, fail: FAIL };
  const width = Math.max(...results.map((r) => r.title.length));
  return results.map((r) => `${icon[r.level]} ${r.title.padEnd(width)}  ${r.text}`).join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const out = (s = '') => process.stdout.write(`${s}\n`);
  if (opts.help || !opts.cameraId) {
    out('Использование: node tools/cameraCheck.js <id камеры> [--host IP] [--http-port 80] [--user admin] [--timeout 8]');
    out('Пароль для --user — в переменной окружения CAMERA_PASSWORD.');
    return opts.help ? 0 : 2;
  }
  require('../services/envLoader.js').loadEnv();
  const { loadCameras } = require('../services/videoConfig.js');
  const { file, cameras, errors } = loadCameras();
  errors.forEach((e) => out(`${WARN} cameras.json: ${e}`));
  const camera = cameras.find((c) => c.id === opts.cameraId);
  if (!camera) {
    out(`${FAIL} камеры «${opts.cameraId}» нет в ${file} (есть: ${cameras.map((c) => c.id).join(', ') || 'нет'})`);
    return 2;
  }
  const src = parseSource(camera.source);
  if (!src && !opts.host) {
    out(`${FAIL} source камеры не rtsp://… — укажите --host`);
    return 2;
  }
  const host = opts.host || src.host;
  const user = opts.user || src?.user || 'admin';
  const password = opts.user ? String(process.env.CAMERA_PASSWORD || '') : src?.password || String(process.env.CAMERA_PASSWORD || '');
  const serverPort = Number(process.env.SERVER_PORT) || 3010;
  const token = String(process.env.CAMERA_EVENT_TOKEN || '').trim();
  out(`Камера ${camera.id} «${camera.title}»: http://${host}${opts.httpPort === 80 ? '' : `:${opts.httpPort}`}, логин ${user}`);
  out(`Сервер: адреса ${localAddresses().join(', ')}, SERVER_PORT ${serverPort}, CAMERA_EVENT_TOKEN ${token ? mask(token) : 'не задан'}\n`);
  const get = createIsapiClient({ host, port: opts.httpPort, user, password, timeoutSec: opts.timeoutSec });
  const results = await runChecks({ get, cameraId: camera.id, token, serverPort, addresses: localAddresses() });
  out(formatResults(results));
  out('\nПодробно — docs/camera-setup.md. Проверка сервера без камеры — тестовый curl из раздела 6.');
  if (results.some((r) => r.fatal)) return 2;
  return results.some((r) => r.level === 'fail') ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => {
    process.stderr.write(`${FAIL} ${e.message}\n`);
    process.exit(2);
  });
}

module.exports = {
  parseArgs, parseSource, parseChallenge, digestAuthorization, createIsapiClient, localAddresses,
  checkHttpHosts, checkMotion, checkTrigger, checkSchedule, checkTime, checkStream, runChecks, formatResults,
};
