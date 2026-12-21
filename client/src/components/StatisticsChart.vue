<!-- components/StatisticsChart.vue -->
<!-- График статистики (SVG, без библиотек): серии с разными единицами — отдельные панели (у каждой одна
     ось Y), разброс min…max при свёртке — бледная полоса, работа регулятора — полосы нагрева / охлаждения,
     события — отметки под осью времени. Наведение (или касание) — линия времени и значения всех серий.
     Цвета серий — классы stat-color-1…8 (mainStyle.css), текст — цветом текста. -->
<template>
  <div ref="box" class="stat-chart" data-test="chart">
    <svg
      v-if="width > 0"
      class="stat-chart-svg"
      :width="width"
      :height="height"
      :viewBox="`0 0 ${width} ${height}`"
      role="img"
      :aria-label="ariaLabel"
      @mousemove="hover"
      @touchstart.passive="hoverTouch"
      @touchmove.passive="hoverTouch"
      @mouseleave="hoverT = null"
    >
      <g v-for="(p, pi) in layout" :key="`p${pi}`" :data-test="`panel-${pi}`">
        <!-- Нагрев / охлаждение -->
        <template v-if="pi === 0">
          <rect
            v-for="(b, bi) in bandRects"
            :key="`b${bi}`"
            :class="`stat-band stat-band--${b.kind}`"
            :x="b.x" :y="p.y0" :width="b.w" :height="p.h"
          />
        </template>
        <g class="stat-grid">
          <line v-for="v in p.yTicks" :key="`gy${v}`" :x1="padL" :x2="width - padR" :y1="p.y(v)" :y2="p.y(v)" />
          <line v-for="t in xTicks" :key="`gx${t.t}`" :x1="x(t.t)" :x2="x(t.t)" :y1="p.y0" :y2="p.y0 + p.h" />
        </g>
        <text v-for="v in p.yTicks" :key="`ty${v}`" class="stat-axis-text" :x="padL - 6" :y="p.y(v) + 4" text-anchor="end">{{ fmt(v) }}</text>
        <text v-if="p.unit" class="stat-axis-text" :x="padL - 6" :y="p.y0 - 6" text-anchor="end">{{ p.unit }}</text>
        <g v-for="s in p.series" :key="s.key" :class="`stat-color-${s.colorIndex + 1}`">
          <polygon v-if="s.range" class="stat-range" :points="s.range" />
          <path class="stat-line" :d="s.path" />
          <circle v-if="s.single" class="stat-dot" :cx="s.single.x" :cy="s.single.y" r="4" />
        </g>
        <line class="stat-axis" :x1="padL" :x2="width - padR" :y1="p.y0 + p.h" :y2="p.y0 + p.h" />
        <text v-if="!p.series.some((s) => s.points.length)" class="stat-axis-text" :x="padL + plotW / 2" :y="p.y0 + p.h / 2" text-anchor="middle">
          Нет данных за период
        </text>
      </g>
      <text v-for="t in xTicks" :key="`tx${t.t}`" class="stat-axis-text" :x="x(t.t)" :y="bottom + 16" text-anchor="middle">{{ t.label }}</text>
      <!-- События -->
      <g
        v-for="(e, ei) in eventMarks"
        :key="`e${ei}`"
        :class="`stat-event stat-event--${e.type}`"
        data-test="event-mark"
      >
        <title>{{ e.text }}</title>
        <path :d="`M${e.x},${bottom + 22} l-5,9 h10 z`" />
      </g>
      <!-- Наведение -->
      <g v-if="tip" class="stat-tip" data-test="tip">
        <line class="stat-tip-line" :x1="tip.x" :x2="tip.x" :y1="padT" :y2="bottom" />
        <rect class="stat-tip-box" :x="tip.boxX" :y="padT" :width="tipW" :height="tip.lines.length * 18 + 10" rx="6" />
        <text
          v-for="(l, li) in tip.lines"
          :key="`tl${li}`"
          class="stat-tip-text"
          :class="l.colorIndex !== undefined ? `stat-color-${l.colorIndex + 1}` : ''"
          :x="tip.boxX + 8" :y="padT + 20 + li * 18"
        >{{ l.text }}</text>
      </g>
    </svg>
  </div>
</template>

<script>
import {
  buildPanels, niceTicks, timeTicks, formatTime, formatValue, nearest, describeEvent, EVENT_TITLES,
} from '@/utils/statisticsModel';

const PAD = { l: 52, r: 12, t: 14, b: 40 };
const TIP_W = 230;

export default {
  name: 'StatisticsChart',
  props: {
    series: { type: Array, default: () => [] },   // [{ key, title, unit, points: [[ts, avg, min, max]] }]
    events: { type: Array, default: () => [] },   // [{ ts, type, title, value, text }]
    from: { type: Number, required: true },
    to: { type: Number, required: true },
  },

  data() {
    return { width: 0, hoverT: null, observer: null, padL: PAD.l, padR: PAD.r, padT: PAD.t, tipW: TIP_W };
  },

  computed: {
    plotW() {
      return Math.max(10, this.width - PAD.l - PAD.r);
    },
    built() {
      return buildPanels(this.series);
    },
    panelH() {
      const n = this.built.panels.length;
      return n > 1 ? 180 : 260;
    },
    height() {
      return PAD.t + this.built.panels.length * this.panelH + (this.built.panels.length - 1) * 26 + PAD.b;
    },
    bottom() {
      return this.height - PAD.b;
    },
    xTicks() {
      return timeTicks(this.from, this.to, Math.max(3, Math.floor(this.plotW / 90)));
    },
    layout() {
      return this.built.panels.map((p, i) => {
        const y0 = PAD.t + i * (this.panelH + 26);
        const h = this.panelH;
        const vals = p.series.flatMap((s) => s.points.flatMap((pt) => [pt[2], pt[3]])).filter(Number.isFinite);
        const { lo, hi, ticks } = vals.length ? niceTicks(Math.min(...vals), Math.max(...vals)) : niceTicks(0, 1);
        const y = (v) => +(y0 + h - ((v - lo) / Math.max(1e-9, hi - lo)) * h).toFixed(1);
        return {
          unit: p.unit, y0, h, y, yTicks: ticks,
          series: p.series.map((s) => this.shape(s, y)),
        };
      });
    },
    bandRects() {
      return this.built.bands.map((b) => {
        const x1 = this.x(Math.max(b.from, this.from));
        const x2 = this.x(Math.min(b.to, this.to));
        return { kind: b.kind, x: x1, w: Math.max(1, +(x2 - x1).toFixed(1)) };
      });
    },
    eventMarks() {
      return this.events
        .filter((e) => e.ts >= this.from && e.ts <= this.to)
        .map((e) => ({ type: e.type, x: this.x(e.ts), text: `${formatTime(e.ts)} · ${EVENT_TITLES[e.type] || e.type}: ${describeEvent(e)}` }));
    },
    tip() {
      if (this.hoverT === null) return null;
      const t = this.hoverT;
      const lines = [{ text: formatTime(t) }];
      for (const p of this.built.panels) {
        for (const s of p.series) {
          const pt = nearest(s.points, t);
          if (pt) lines.push({ text: `${s.title}: ${formatValue(pt[1], s.unit)}`, colorIndex: s.colorIndex });
        }
      }
      const band = this.built.bands.find((b) => t >= b.from && t < b.to);
      if (band) lines.push({ text: band.kind === 'heat' ? 'нагрев' : 'охлаждение' });
      const x = this.x(t);
      const boxX = x + 10 + TIP_W > this.width ? x - 10 - TIP_W : x + 10;
      return { x, boxX: Math.max(0, boxX), lines };
    },
    ariaLabel() {
      return `График: ${this.series.map((s) => s.title).join(', ')}, ${formatTime(this.from)} — ${formatTime(this.to)}`;
    },
  },

  mounted() {
    this.measure();
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.measure());
      this.observer.observe(this.$refs.box);
    }
  },

  beforeUnmount() {
    if (this.observer) this.observer.disconnect();
  },

  methods: {
    measure() {
      const w = this.$refs.box?.clientWidth || 0;
      this.width = w > 0 ? w : 800;
    },
    x(t) {
      return +(PAD.l + ((t - this.from) / Math.max(1, this.to - this.from)) * this.plotW).toFixed(1);
    },
    fmt(v) {
      return Math.abs(v) >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10).replace('.', ',');
    },
    // Линия с разрывами (точек нет дольше 10 шагов), полоса разброса, одиночная точка
    shape(s, y) {
      const pts = s.points.filter((p) => Number.isFinite(p[1]));
      const gap = pts.length > 1 ? Math.max(600, 10 * ((pts[pts.length - 1][0] - pts[0][0]) / (pts.length - 1))) : 0;
      let path = '';
      pts.forEach((p, i) => {
        path += `${i === 0 || p[0] - pts[i - 1][0] > gap ? 'M' : 'L'}${this.x(p[0])},${y(p[1])}`;
      });
      const spread = pts.some((p) => Number.isFinite(p[2]) && p[2] !== p[3]);
      const range = spread
        ? [...pts.map((p) => `${this.x(p[0])},${y(p[3])}`), ...pts.slice().reverse().map((p) => `${this.x(p[0])},${y(p[2])}`)].join(' ')
        : null;
      return {
        ...s, points: pts, path, range, single: pts.length === 1 ? { x: this.x(pts[0][0]), y: y(pts[0][1]) } : null,
      };
    },
    hoverAt(clientX) {
      const rect = this.$el.querySelector('svg')?.getBoundingClientRect();
      if (!rect) return;
      const px = clientX - rect.left;
      if (px < PAD.l || px > this.width - PAD.r) {
        this.hoverT = null;
        return;
      }
      this.hoverT = this.from + ((px - PAD.l) / this.plotW) * (this.to - this.from);
    },
    hover(e) {
      this.hoverAt(e.clientX);
    },
    hoverTouch(e) {
      if (e.touches?.[0]) this.hoverAt(e.touches[0].clientX);
    },
  },
};
</script>
