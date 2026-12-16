// healthMonitor.test.js
'use strict';

const logger = require('../../services/logger.js');
const { createHealthMonitor, isLoopback } = require('../../services/healthMonitor.js');

const MB = 1048576;

function fakeHistogram() {
  return {
    count: 10,
    max: 60e6,            // значения гистограммы включают шаг 20 мс
    enable: jest.fn(),
    disable: jest.fn(),
    reset: jest.fn(),
    percentile: (p) => (p === 99 ? 32e6 : 20e6),
  };
}

describe('healthMonitor', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('snapshot: память в МБ, задержка цикла событий, счётчики сервера', () => {
    const hm = createHealthMonitor({
      getCounts: () => ({ VUE: 2, nRED: 1 }),
      memoryUsage: () => ({ rss: 100 * MB, heapUsed: 30 * MB, heapTotal: 40 * MB, external: 5 * MB, arrayBuffers: 2 * MB }),
      createHistogram: fakeHistogram,
      intervalMs: 0,
    });
    hm.start();
    const s = hm.snapshot();
    hm.stop();

    expect(s.memoryMb).toEqual({ rss: 100, heapUsed: 30, heapTotal: 40, external: 5, arrayBuffers: 2 });
    expect(s.eventLoop).toEqual({ p50Ms: 0, p99Ms: 12, maxMs: 40 });
    expect(s.counts).toEqual({ VUE: 2, nRED: 1 });
    expect(typeof s.activeResources).toBe('number');
  });

  test('ошибка в getCounts не ломает отчёт', () => {
    const hm = createHealthMonitor({ getCounts: () => { throw new Error('boom'); }, createHistogram: fakeHistogram, intervalMs: 0 });
    expect(hm.snapshot().counts).toEqual({ countsError: 'boom' });
  });

  test('отчёт раз в интервал одной строкой; задержки считаются за интервал', () => {
    jest.useFakeTimers();
    const info = jest.spyOn(logger, 'logInfoMessage').mockImplementation(() => {});
    const hist = fakeHistogram();
    const hm = createHealthMonitor({ getCounts: () => ({ VUE: 3 }), createHistogram: () => hist, intervalMs: 60000 });
    hm.start();
    info.mockClear();

    jest.advanceTimersByTime(60000);
    hm.stop();

    const lines = info.mock.calls.map((c) => c[0]).filter((l) => l.startsWith('[health] - работает'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/RSS .* МБ/);
    expect(lines[0]).toContain('p99 12 мс');
    expect(lines[0]).toContain('VUE 3');
    expect(hist.reset).toHaveBeenCalled();
    expect(hist.disable).toHaveBeenCalled();
  });

  test('блокировка цикла событий дольше порога — ошибка в лог', () => {
    const error = jest.spyOn(logger, 'logErrorMessage').mockImplementation(() => {});
    let t = 0;
    const hm = createHealthMonitor({ now: () => t, stallMs: 2000, createHistogram: fakeHistogram, intervalMs: 0 });
    hm.start();
    hm.stop(); // таймер не нужен — вызываем проверку вручную

    t = 1500; // обычный тик (+500 мс задержки)
    hm.checkStall();
    expect(error).not.toHaveBeenCalled();

    t = 1500 + 1000 + 5000; // следующий тик опоздал на 5 с
    expect(hm.checkStall()).toBe(5000);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('заблокирован 5000 мс'));
    expect(hm.snapshot().maxStallMs).toBe(5000);
  });

  test('isLoopback: только запросы с этой машины', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback('192.168.1.10')).toBe(false);
    expect(isLoopback(undefined)).toBe(false);
  });
});
