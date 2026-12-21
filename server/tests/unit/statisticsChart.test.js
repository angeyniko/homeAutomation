'use strict';

const { renderSvg, renderPng, niceTicks, timeTicks } = require('../../services/statisticsChart.js');

const TO = 1_800_000_000;
const FROM = TO - 86400;
const pts = (n, f) => Array.from({ length: n }, (_, i) => [FROM + i * 600, f(i), f(i) - 0.2, f(i) + 0.2]);

describe('statisticsChart', () => {
  test('шкалы', () => {
    expect(niceTicks(19.3, 22.8).ticks).toEqual([19, 20, 21, 22, 23]);
    expect(niceTicks(5, 5).ticks.length).toBeGreaterThan(1);
    const t = timeTicks(FROM, TO);
    expect(t.length).toBeGreaterThan(3);
    expect(t[0].label).toMatch(/^\d\d:\d\d$/);
    expect(timeTicks(FROM - 30 * 86400, TO)[0].label).toMatch(/^\d\d\.\d\d$/);
  });

  test('SVG: панели по единицам, легенда, полосы нагрева, экранирование', () => {
    const svg = renderSvg({
      title: 'Спальня <сутки>', from: FROM, to: TO,
      series: [
        { key: 'r|dTemp01', title: 'Температура', unit: '°C', points: pts(144, (i) => 21 + Math.sin(i / 10)) },
        { key: 'r|dHum01', title: 'Влажность', unit: '%', points: pts(144, () => 45) },
        { key: 'reg|bed|demand', title: 'работа', unit: '', points: [[FROM, 1], [FROM + 3600, 0]] },
      ],
      events: [{ ts: FROM + 100, type: 'notification' }],
    });
    expect(svg).toContain('Спальня &lt;сутки&gt;');
    expect(svg).toContain('Температура, °C');
    expect(svg).toContain('>%</text>');
    expect(svg).toContain('нагрев');
    expect(svg.match(/<path d="M/g).length).toBeGreaterThanOrEqual(3); // 2 линии + отметка события
  });

  test('нет данных — подпись', () => {
    expect(renderSvg({ from: FROM, to: TO, series: [{ key: 'a', title: 'A', unit: '', points: [] }] })).toContain('Нет данных за период');
  });

  test('PNG со шрифтом из пакета', async () => {
    const png = await renderPng({ title: 'Тест', from: FROM, to: TO, series: [{ key: 'a', title: 'Температура', unit: '°C', points: pts(10, (i) => i) }] });
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.length).toBeGreaterThan(5000);
  });
});
