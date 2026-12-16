// services/healthMonitor.js
// Наблюдение за здоровьем процесса — чтобы отличить утечку памяти от блокировки цикла событий.
//
//  • Раз в HEALTH_LOG_INTERVAL_MIN минут (по умолчанию 5; 0 — выключено) одна строка в лог (info):
//    память (RSS, куча V8, external), задержка цикла событий за интервал (p99, max),
//    число активных ресурсов Node (сокеты, таймеры, процессы) и счётчики сервера (соединения, очереди).
//    Рост RSS/heap от строки к строке — утечка; рост «ресурсов» — незакрытые сокеты/таймеры.
//  • Цикл событий заблокирован дольше HEALTH_STALL_MS (по умолчанию 2000 мс) — сразу ошибка в лог:
//    это и есть «процесс жив, но не отвечает».
//  • snapshot() — те же данные объектом, для GET /health (serverapp.js, только с localhost).
'use strict';

const { monitorEventLoopDelay } = require('perf_hooks');
const logger = require('./logger.js');

const STALL_CHECK_MS = 1000;
const HISTOGRAM_RESOLUTION_MS = 20;
const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;
// Гистограмма меряет срабатывание таймера с шагом resolution, и шаг входит в каждое значение:
// вычитаем его, чтобы в отчёте была собственная задержка цикла событий
const ms = (ns) => Math.max(0, Math.round((ns / 1e6 - HISTOGRAM_RESOLUTION_MS) * 10) / 10);

function createHealthMonitor({
  getCounts = () => ({}),
  intervalMs = (parseFloat(process.env.HEALTH_LOG_INTERVAL_MIN) >= 0
    ? parseFloat(process.env.HEALTH_LOG_INTERVAL_MIN) : 5) * 60000,
  stallMs = parseInt(process.env.HEALTH_STALL_MS, 10) || 2000,
  now = Date.now,
  memoryUsage = () => process.memoryUsage(),
  createHistogram = () => monitorEventLoopDelay({ resolution: HISTOGRAM_RESOLUTION_MS }),
} = {}) {
  let histogram = null;
  let logTimer = null;
  let stallTimer = null;
  let lastTick = 0;
  let maxStallMs = 0; // самая долгая блокировка с момента запуска

  function counts() {
    try {
      return getCounts() || {};
    } catch (e) {
      return { countsError: e.message };
    }
  }

  function snapshot() {
    const m = memoryUsage();
    return {
      uptimeSec: Math.round(process.uptime()),
      memoryMb: {
        rss: mb(m.rss),
        heapUsed: mb(m.heapUsed),
        heapTotal: mb(m.heapTotal),
        external: mb(m.external),
        arrayBuffers: mb(m.arrayBuffers || 0),
      },
      eventLoop: histogram && histogram.count > 0
        ? { p50Ms: ms(histogram.percentile(50)), p99Ms: ms(histogram.percentile(99)), maxMs: ms(histogram.max) }
        : null,
      maxStallMs,
      activeResources: typeof process.getActiveResourcesInfo === 'function'
        ? process.getActiveResourcesInfo().length
        : null,
      counts: counts(),
    };
  }

  function logLine() {
    const s = snapshot();
    const c = Object.entries(s.counts).map(([k, v]) => `${k} ${v}`).join(', ');
    logger.logInfoMessage(
      `[health] - работает ${s.uptimeSec} с; память: RSS ${s.memoryMb.rss} МБ, ` +
      `heap ${s.memoryMb.heapUsed}/${s.memoryMb.heapTotal} МБ, external ${s.memoryMb.external} МБ; ` +
      `цикл событий: ${s.eventLoop ? `p99 ${s.eventLoop.p99Ms} мс, max ${s.eventLoop.maxMs} мс` : 'нет данных'}; ` +
      `ресурсов ${s.activeResources ?? '—'}${c ? `; ${c}` : ''}`
    );
    histogram?.reset(); // задержки — за интервал, а не с запуска
    return s;
  }

  // Таймер раз в секунду: если он сработал заметно позже, цикл событий был занят всё это время
  function checkStall() {
    const t = now();
    const lag = t - lastTick - STALL_CHECK_MS;
    lastTick = t;
    if (lag > stallMs) {
      maxStallMs = Math.max(maxStallMs, lag);
      logger.logErrorMessage(`[health] - цикл событий был заблокирован ${lag} мс (порог ${stallMs} мс)`);
    }
    return lag;
  }

  function start() {
    if (stallTimer) return;
    try {
      histogram = createHistogram();
      histogram.enable();
    } catch (e) {
      histogram = null;
      logger.logErrorMessage(`[health] - monitorEventLoopDelay недоступен: ${e.message}`);
    }
    lastTick = now();
    stallTimer = setInterval(checkStall, STALL_CHECK_MS);
    stallTimer.unref?.();
    if (intervalMs > 0) {
      logTimer = setInterval(logLine, intervalMs);
      logTimer.unref?.();
    }
    logger.logInfoMessage(
      `[health] - мониторинг запущен: отчёт ${intervalMs > 0 ? `раз в ${intervalMs / 60000} мин` : 'выключен'}, ` +
      `порог блокировки ${stallMs} мс`
    );
  }

  function stop() {
    clearInterval(stallTimer);
    clearInterval(logTimer);
    stallTimer = null;
    logTimer = null;
    histogram?.disable();
  }

  return { start, stop, snapshot, logLine, checkStall };
}

// Запрос с этой же машины (IPv4, IPv6, IPv4 в IPv6)
const isLoopback = (addr) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr);

module.exports = { createHealthMonitor, isLoopback };
