// services/statisticsChart.js
// График статистики картинкой (Telegram /chart): SVG строится здесь, в PNG его переводит
// @resvg/resvg-wasm со шрифтом DejaVu Sans (пакет dejavu-fonts-ttf) — системные шрифты не нужны.
//
//   renderSvg({ title, from, to, series, events }) → строка SVG
//   renderPng(...)                                  → Promise<Buffer PNG>
//
// Серии с разными единицами — отдельные панели (у каждой панели одна ось Y). Работа регулятора
// (reg|…|demand: 1 нагрев, -1 охлаждение) — полосы под линиями. События — отметки внизу.
// Время подписей — московское (как в остальном сервере), без перехода на летнее время.
'use strict';

const fs = require('fs');

const COLORS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const TEXT = '#191919';
const TEXT2 = '#666666';
const GRID = '#e6e6e6';
const HEAT = 'rgba(236,70,71,0.14)';
const COOL = 'rgba(37,125,224,0.14)';
const EVENT_COLORS = { notification: '#ec4647', scenario: '#6a4ce2', regulator: '#f47230', mode: '#008a17', command: '#257de0', connection: '#666666' };
const TZ_MS = 3 * 3600 * 1000;
const W = 1000;
const PAD = { left: 64, right: 24, top: 64, bottom: 46 };

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function niceTicks(min, max, count = 5) {
  if (min === max) {
    const d = Math.abs(min) * 0.1 || 1;
    min -= d;
    max += d;
  }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { lo, hi, ticks };
}

function timeTicks(from, to) {
  const span = to - from;
  const steps = [600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 86400, 2 * 86400, 7 * 86400, 14 * 86400, 30 * 86400, 61 * 86400];
  const step = steps.find((s) => span / s <= 8) || 91 * 86400;
  const tz = TZ_MS / 1000;
  const ticks = [];
  for (let t = Math.ceil((from + tz) / step) * step - tz; t <= to; t += step) ticks.push(t);
  const fmt = (t) => {
    const d = new Date(t * 1000 + TZ_MS);
    const p = (n) => String(n).padStart(2, '0');
    if (step < 86400) return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
    return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}`;
  };
  return ticks.map((t) => ({ t, label: fmt(t) }));
}

function fmtNum(v) {
  return Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
}

function fmtDate(t) {
  const d = new Date(t * 1000 + TZ_MS);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// series: [{ key, title, unit, points: [[ts, avg, min, max]] }]; events: [{ ts, type, title, value }]
function renderSvg({ title = 'Статистика', from, to, series = [], events = [] }) {
  const isDemand = (s) => /^reg\|.+\|demand$/.test(s.key);
  const demand = series.filter(isDemand);
  const lines = series.filter((s) => !isDemand(s));
  const color = new Map(lines.map((s, i) => [s.key, COLORS[i % COLORS.length]]));
  // Панели по единицам
  const panels = [];
  for (const s of lines) {
    const unit = s.unit || '';
    let p = panels.find((x) => x.unit === unit);
    if (!p) panels.push(p = { unit, series: [] });
    p.series.push(s);
  }
  if (!panels.length) panels.push({ unit: '', series: [] });
  const panelH = panels.length > 1 ? 240 : 340;
  const gap = 34;
  const legendRows = Math.ceil(lines.length / 3) + (series.some(isDemand) ? 1 : 0);
  const top = PAD.top + legendRows * 20;
  const H = top + panels.length * panelH + (panels.length - 1) * gap + PAD.bottom + (events.length ? 16 : 0);
  const plotW = W - PAD.left - PAD.right;
  const x = (t) => PAD.left + ((t - from) / Math.max(1, to - from)) * plotW;
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="DejaVu Sans" font-size="13">`);
  out.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);
  out.push(`<text x="${PAD.left}" y="28" font-size="18" font-weight="bold" fill="${TEXT}">${esc(title)}</text>`);
  out.push(`<text x="${W - PAD.right}" y="28" text-anchor="end" fill="${TEXT2}">${esc(`${fmtDate(from)} — ${fmtDate(to)}`)}</text>`);
  // Легенда: цвет — у линии, текст — цветом текста
  lines.forEach((s, i) => {
    const lx = PAD.left + (i % 3) * (plotW / 3);
    const ly = 52 + Math.floor(i / 3) * 20;
    out.push(`<line x1="${lx}" y1="${ly - 4}" x2="${lx + 18}" y2="${ly - 4}" stroke="${color.get(s.key)}" stroke-width="3" stroke-linecap="round"/>`);
    out.push(`<text x="${lx + 24}" y="${ly}" fill="${TEXT}">${esc(`${s.title || s.key}${s.unit ? `, ${s.unit}` : ''}`)}</text>`);
  });
  if (demand.length) {
    const ly = 52 + Math.ceil(lines.length / 3) * 20;
    out.push(`<rect x="${PAD.left}" y="${ly - 11}" width="18" height="12" fill="${HEAT}"/><text x="${PAD.left + 24}" y="${ly}" fill="${TEXT}">нагрев</text>`);
    out.push(`<rect x="${PAD.left + 100}" y="${ly - 11}" width="18" height="12" fill="${COOL}"/><text x="${PAD.left + 124}" y="${ly}" fill="${TEXT}">охлаждение</text>`);
  }
  const xt = timeTicks(from, to);
  panels.forEach((p, pi) => {
    const y0 = top + pi * (panelH + gap);
    const y1 = y0 + panelH;
    const vals = p.series.flatMap((s) => s.points.flatMap((pt) => [pt[2], pt[3]])).filter(Number.isFinite);
    const { lo, hi, ticks } = vals.length ? niceTicks(Math.min(...vals), Math.max(...vals)) : niceTicks(0, 1);
    const y = (v) => y1 - ((v - lo) / Math.max(1e-9, hi - lo)) * panelH;
    // Работа регулятора — полосы на всю высоту панели (только в первой)
    if (pi === 0) {
      for (const d of demand) {
        // Подряд идущие точки одного состояния — одна полоса
        const pts = d.points;
        for (let i = 0; i < pts.length;) {
          const v = Math.sign(Math.round(pts[i][1] || 0));
          let j = i;
          while (j + 1 < pts.length && Math.sign(Math.round(pts[j + 1][1] || 0)) === v) j++;
          if (v) {
            const xa = x(pts[i][0]);
            const xb = x(j + 1 < pts.length ? pts[j + 1][0] : Math.min(to, pts[j][0] + 60));
            out.push(`<rect x="${xa.toFixed(1)}" y="${y0}" width="${Math.max(1, xb - xa).toFixed(1)}" height="${panelH}" fill="${v > 0 ? HEAT : COOL}"/>`);
          }
          i = j + 1;
        }
      }
    }
    for (const v of ticks) {
      out.push(`<line x1="${PAD.left}" y1="${y(v).toFixed(1)}" x2="${W - PAD.right}" y2="${y(v).toFixed(1)}" stroke="${GRID}" stroke-width="1"/>`);
      out.push(`<text x="${PAD.left - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" fill="${TEXT2}">${fmtNum(v)}</text>`);
    }
    if (p.unit) out.push(`<text x="${PAD.left - 8}" y="${y0 - 8}" text-anchor="end" fill="${TEXT2}">${esc(p.unit)}</text>`);
    for (const { t } of xt) {
      out.push(`<line x1="${x(t).toFixed(1)}" y1="${y0}" x2="${x(t).toFixed(1)}" y2="${y1}" stroke="${GRID}" stroke-width="1"/>`);
    }
    for (const s of p.series) {
      const c = color.get(s.key);
      const pts = s.points.filter((pt) => Number.isFinite(pt[1]));
      if (!pts.length) continue;
      // Разброс (min…max) при свёртке — бледная полоса под линией
      if (pts.some((pt) => pt[2] !== pt[3])) {
        const upper = pts.map((pt) => `${x(pt[0]).toFixed(1)},${y(pt[3]).toFixed(1)}`);
        const lower = pts.slice().reverse().map((pt) => `${x(pt[0]).toFixed(1)},${y(pt[2]).toFixed(1)}`);
        out.push(`<polygon points="${[...upper, ...lower].join(' ')}" fill="${c}" fill-opacity="0.12"/>`);
      }
      // Разрыв линии, если точек нет дольше 10 шагов
      const gapSec = pts.length > 1 ? Math.max(600, 10 * ((pts[pts.length - 1][0] - pts[0][0]) / (pts.length - 1))) : 0;
      let d = '';
      pts.forEach((pt, i) => {
        const move = i === 0 || pt[0] - pts[i - 1][0] > gapSec;
        d += `${move ? 'M' : 'L'}${x(pt[0]).toFixed(1)},${y(pt[1]).toFixed(1)}`;
      });
      out.push(`<path d="${d}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
      if (pts.length === 1) out.push(`<circle cx="${x(pts[0][0]).toFixed(1)}" cy="${y(pts[0][1]).toFixed(1)}" r="4" fill="${c}"/>`);
    }
    out.push(`<line x1="${PAD.left}" y1="${y1}" x2="${W - PAD.right}" y2="${y1}" stroke="${TEXT2}" stroke-width="1"/>`);
    if (!p.series.some((s) => s.points.length)) {
      out.push(`<text x="${PAD.left + plotW / 2}" y="${y0 + panelH / 2}" text-anchor="middle" fill="${TEXT2}" font-size="16">Нет данных за период</text>`);
    }
  });
  const bottom = top + panels.length * panelH + (panels.length - 1) * gap;
  for (const { t, label } of xt) {
    out.push(`<text x="${x(t).toFixed(1)}" y="${bottom + 18}" text-anchor="middle" fill="${TEXT2}">${label}</text>`);
  }
  // События — отметки под осью времени
  for (const e of events) {
    if (e.ts < from || e.ts > to) continue;
    const ex = x(e.ts).toFixed(1);
    const c = EVENT_COLORS[e.type] || TEXT2;
    out.push(`<path d="M${ex},${bottom + 26} l-5,9 h10 z" fill="${c}"/>`);
  }
  out.push('</svg>');
  return out.join('\n');
}

// ── PNG ─────────────────────────────────────────────────────────────────
let ready = null;

function init() {
  if (!ready) {
    ready = (async () => {
      const resvg = require('@resvg/resvg-wasm');
      await resvg.initWasm(fs.readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));
      const fonts = ['DejaVuSans.ttf', 'DejaVuSans-Bold.ttf']
        .map((f) => new Uint8Array(fs.readFileSync(require.resolve(`dejavu-fonts-ttf/ttf/${f}`))));
      return { resvg, fonts };
    })();
    ready.catch(() => { ready = null; });
  }
  return ready;
}

async function renderPng(opts) {
  const { resvg, fonts } = await init();
  const svg = renderSvg(opts);
  const r = new resvg.Resvg(svg, {
    font: { fontBuffers: fonts, loadSystemFonts: false, defaultFontFamily: 'DejaVu Sans' },
    fitTo: { mode: 'width', value: W },
  });
  const png = r.render().asPng();
  return Buffer.from(png);
}

module.exports = { renderSvg, renderPng, niceTicks, timeTicks };
