<!-- components/StatisticsScreen.vue -->
<!-- Экран «Статистика» (/statistics; есть, только если на сервере STATISTICS_ENABLED=true, docs/statistics.md).
     Просмотр — уровень 1: графики записываемых параметров и регуляторов за сутки / неделю / месяц / год / свой
     период, отметки событий, журнал событий с фильтром, сохранённые графики.
     Настройка — уровень 2: что записывать (параметры, работа регуляторов, события), сохранение графиков.
     Адрес можно открыть с выбором: /statistics?series=room01|dTemp01,reg|bed|measured&period=week -->
<template>
  <div class="scenario-page stat-page">
    <div class="scenario-toolbar">
      <h3>Статистика</h3>
    </div>

    <p v-if="!enabled" class="notification-hint" data-test="disabled">Статистика выключена на сервере.</p>
    <template v-else>
      <!-- Сохранённые графики -->
      <div v-if="views.length" class="notification-chips" data-test="views">
        <button
          v-for="v in views"
          :key="v.id"
          type="button"
          class="notification-chip"
          :class="{ active: viewId === v.id }"
          :data-test="`view-${v.id}`"
          @click="openView(v)"
        >{{ v.title }}</button>
      </div>

      <!-- Период -->
      <div class="notification-chips" data-test="periods">
        <button
          v-for="p in periods"
          :key="p.key"
          type="button"
          class="notification-chip"
          :class="{ active: period === p.key }"
          :data-test="`period-${p.key}`"
          @click="setPeriod(p.key)"
        >{{ p.label }}</button>
        <button type="button" class="notification-chip" :class="{ active: period === 'custom' }" data-test="period-custom" @click="setPeriod('custom')">Свой</button>
      </div>
      <div v-if="period === 'custom'" class="regulator-period-row" data-test="custom-range">
        <input v-model="custom.from" type="date" aria-label="С даты" @change="load" />
        <span>—</span>
        <input v-model="custom.to" type="date" aria-label="По дату" @change="load" />
      </div>

      <!-- Что показать -->
      <section class="settings-group scenario-section">
        <h3 class="settings-group-title scenario-collapse" data-test="picker-toggle" @click="showPicker = !showPicker">
          Параметры на графике ({{ selected.length }} из {{ maxSeries }}) {{ showPicker ? '▾' : '▸' }}
        </h3>
        <p v-if="loaded && !options.length" class="notification-hint" data-test="nothing">
          Ничего не записывается.<template v-if="canEdit"> Выберите параметры в разделе «Что записывать» ниже или в настройках карточки (вкладка «Статистика»).</template>
        </p>
        <template v-if="showPicker">
          <div v-for="g in groups" :key="g.room" class="stat-pick-group">
            <span class="notification-hint">{{ g.title }}</span>
            <label v-for="o in g.items" :key="o.key" class="scenario-option scenario-option--inline">
              <input
                type="checkbox"
                :checked="selected.includes(o.key)"
                :disabled="!selected.includes(o.key) && selected.length >= maxSeries"
                :data-test="`pick-${o.key}`"
                @change="toggleSeries(o.key, $event.target.checked)"
              />
              <span>{{ o.title }}</span>
            </label>
          </div>
        </template>
      </section>

      <!-- График -->
      <section v-if="selected.length" class="settings-group scenario-section">
        <ul v-if="legend.length > 1" class="stat-legend" data-test="legend">
          <li v-for="l in legend" :key="l.key" :class="`stat-color-${l.colorIndex + 1}`">
            <span class="stat-legend-swatch" aria-hidden="true"></span>{{ l.title }}<template v-if="l.unit">, {{ l.unit }}</template>
          </li>
          <li v-if="hasDemand"><span class="stat-legend-swatch stat-legend-swatch--heat" aria-hidden="true"></span>нагрев</li>
          <li v-if="hasDemand"><span class="stat-legend-swatch stat-legend-swatch--cool" aria-hidden="true"></span>охлаждение</li>
        </ul>
        <p v-if="busy" class="notification-hint">Загрузка…</p>
        <p v-if="error" class="notification-error" role="alert" data-test="error">{{ error }}</p>
        <StatisticsChart v-if="data" :series="data.series" :events="chartEvents" :from="data.from" :to="data.to" />
        <p v-if="data" class="notification-hint" data-test="resolution">{{ resolutionText }}</p>

        <div v-if="canEdit" class="regulator-period-row">
          <input v-model="viewTitle" type="text" maxlength="100" placeholder="Название графика" aria-label="Название графика" data-test="view-title" />
          <button type="button" class="notification-add" :disabled="!viewTitle.trim()" data-test="save-view" @click="saveView">Сохранить график</button>
          <button v-if="viewId" type="button" class="notification-remove" data-test="delete-view" @click="deleteView">Удалить «{{ currentView?.title }}»</button>
        </div>
      </section>

      <!-- Журнал событий -->
      <section class="settings-group scenario-section">
        <h3 class="settings-group-title">События</h3>
        <div class="notification-chips">
          <button
            v-for="g in eventGroups"
            :key="g.type"
            type="button"
            class="notification-chip small-chip"
            :class="{ active: eventTypes.includes(g.type) }"
            :data-test="`etype-${g.type}`"
            @click="toggleEventType(g.type)"
          >{{ g.label }}</button>
        </div>
        <p v-if="!journal.length" class="notification-hint" data-test="no-events">Событий за период нет.</p>
        <ul class="stat-journal" data-test="journal">
          <li v-for="(e, i) in journal" :key="i" :class="`stat-event--${e.type}`">
            <span class="stat-journal-time">{{ time(e.ts) }}</span>
            <span class="stat-journal-type">{{ eventTitle(e.type) }}</span>
            <span>{{ describe(e) }}</span>
          </li>
        </ul>
        <button v-if="journal.length >= journalLimit" type="button" class="notification-add" data-test="more" @click="more">Ещё</button>
      </section>

      <!-- Что записывать -->
      <section v-if="canEdit" class="settings-group scenario-section">
        <h3 class="settings-group-title scenario-collapse" data-test="settings-toggle" @click="showSettings = !showSettings">
          Что записывать {{ showSettings ? '▾' : '▸' }}
        </h3>
        <template v-if="showSettings">
          <div class="scenario-option">
            <span>События</span>
            <label v-for="g in eventGroups" :key="g.key" class="scenario-option scenario-option--inline">
              <input type="checkbox" :checked="config.events[g.key] !== false" :data-test="`event-${g.key}`" @change="setEvent(g.key, $event.target.checked)" />
              <span>{{ g.label }} <span class="notification-hint">— {{ g.hint }}</span></span>
            </label>
          </div>

          <div v-if="regulatorList.length" class="scenario-option">
            <span>Работа регуляторов (измерено, уставка, нагрев / охлаждение — раз в минуту)</span>
            <label v-for="r in regulatorList" :key="r.id" class="scenario-option scenario-option--inline">
              <input type="checkbox" :checked="regulatorOn(r.id)" :data-test="`reg-${r.id}`" @change="setRegulator(r.id, $event.target.checked)" />
              <span>{{ r.title }}</span>
            </label>
          </div>

          <div class="scenario-option">
            <span>Параметры</span>
            <StatisticsParamForm
              v-for="p in recorded"
              :key="p.key"
              :room="p.room"
              :item="p.item"
              :title="p.name"
              :unit="p.unit"
              :rule="p.rule"
              :options="points"
              can-edit
            />
            <div class="regulator-period-row">
              <ScenarioPointSelect v-model="addPoint" :options="points" label="Добавить параметр" data-test="add-point" />
            </div>
            <StatisticsParamForm
              v-if="addTarget"
              :key="`new-${addTarget.key}`"
              :room="addTarget.room"
              :item="addTarget.item"
              :title="`${addTarget.roomTitle} · ${addTarget.title}`"
              :unit="addTarget.unit"
              :request="addTarget.section === 'setpoints' ? 'setpoints' : ''"
              :rule="null"
              :options="points"
              can-edit
              @saved="addPoint = { room: '', item: '' }"
            />
          </div>

          <p v-for="(n, i) in notes" :key="`n${i}`" class="notification-hint" data-test="note">⚠ {{ n }}</p>
          <p v-if="info" class="notification-hint" data-test="info">
            Занято {{ sizeText }}. Хранится: все значения — {{ settings?.retention?.rawDays }} сут., по 5 минут — {{ settings?.retention?.m5Days }} сут.,
            по часу — {{ settings?.retention?.h1Days }} сут., события — {{ settings?.retention?.eventsDays }} сут.
            На диск — раз в {{ settings?.flushSec }} с.
          </p>
        </template>
      </section>
    </template>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import StatisticsChart from './StatisticsChart.vue';
import StatisticsParamForm from './StatisticsParamForm.vue';
import ScenarioPointSelect from './ScenarioPointSelect.vue';
import { pointOptions, findPoint } from '@/utils/scenarioModel';
import {
  PERIODS, MAX_SERIES, EVENT_GROUPS, EVENT_TITLES, seriesOptions, groupByRoom, buildPanels, isDemandKey,
  rangeOf, formatTime, describeEvent,
} from '@/utils/statisticsModel';
import logger from '@/store/modules/logger.js';

const EDIT_LEVEL = 2;
const RESOLUTION_TEXT = { raw: 'все записанные значения', '5m': 'по 5 минут (среднее, разброс — полосой)', '1h': 'по часу (среднее, разброс — полосой)' };

export default {
  name: 'StatisticsScreen',
  components: { StatisticsChart, StatisticsParamForm, ScenarioPointSelect },

  data() {
    const q = this.$route?.query || {};
    return {
      periods: PERIODS,
      period: PERIODS.some((p) => p.key === q.period) ? q.period : 'day',
      custom: { from: '', to: '' },
      selected: q.series ? String(q.series).split(',').filter(Boolean).slice(0, MAX_SERIES) : [],
      viewId: null,
      viewTitle: '',
      showPicker: !q.series,
      showSettings: false,
      data: null,
      busy: false,
      error: '',
      journal: [],
      journalLimit: 100,
      eventTypes: EVENT_GROUPS.map((g) => g.type),
      eventGroups: EVENT_GROUPS,
      addPoint: { room: '', item: '' },
      maxSeries: MAX_SERIES,
      loadSeq: 0,
    };
  },

  computed: {
    ...mapGetters(['dID', 'level']),
    ...mapGetters('config', ['getConfig']),
    ...mapGetters('sortParams', ['getSensorTitle', 'getUnit']),
    ...mapGetters('statistics', ['enabled', 'loaded', 'config', 'settings', 'notes', 'info', 'regulatorOn', 'views']),
    ...mapGetters('regulators', { regulatorsList: 'list' }),

    canEdit() {
      return (this.level || 0) >= EDIT_LEVEL;
    },
    points() {
      return pointOptions(this.getConfig(this.dID) || {}, { titleOf: this.getSensorTitle, unitOf: this.getUnit });
    },
    regulatorMap() {
      return Object.fromEntries((this.regulatorsList || []).map((r) => [r.id, r]));
    },
    regulatorList() {
      return this.regulatorsList || [];
    },
    options() {
      return seriesOptions(this.config, this.points, this.regulatorMap);
    },
    groups() {
      return groupByRoom(this.options);
    },
    recorded() {
      return Object.entries(this.config.params).map(([key, rule]) => {
        const p = findPoint(this.points, rule);
        return {
          key, room: rule.room, item: rule.item, rule, unit: p?.unit || '',
          name: p ? `${p.roomTitle} · ${p.title}` : `${rule.room}/${rule.item}`,
        };
      });
    },
    addTarget() {
      const p = findPoint(this.points, this.addPoint);
      return p && !this.config.params[p.key] ? p : null;
    },
    legend() {
      return buildPanels((this.data?.series || []).map((s) => ({ ...s, title: this.titleOf(s) }))).panels.flatMap((p) => p.series);
    },
    hasDemand() {
      return (this.data?.series || []).some((s) => isDemandKey(s.key));
    },
    chartEvents() {
      return (this.data?.events || []).filter((e) => this.eventTypes.includes(e.type));
    },
    currentView() {
      return this.views.find((v) => v.id === this.viewId) || null;
    },
    resolutionText() {
      return `На графике: ${RESOLUTION_TEXT[this.data?.resolution] || ''}.`;
    },
    sizeText() {
      const b = this.info?.sizeBytes || 0;
      return b > 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} МБ` : `${Math.round(b / 1024)} КБ`;
    },
  },

  watch: {
    enabled(on) {
      if (on) this.init();
    },
  },

  created() {
    if (this.enabled) this.init();
  },

  methods: {
    init() {
      const warn = (what) => (e) => logger.warn(`[StatisticsScreen] ${what}:`, e.message);
      this.$store.dispatch('statistics/request').catch(warn('настройки'));
      if (this.canEdit) this.$store.dispatch('statistics/requestInfo').catch(warn('сведения'));
      if ((this.level || 0) >= 2) this.$store.dispatch('regulators/request').catch(warn('регуляторы'));
      this.load();
    },

    titleOf(s) {
      return this.options.find((o) => o.key === s.key)?.title || s.title || s.key;
    },
    time: formatTime,
    describe: describeEvent,
    eventTitle(type) {
      return EVENT_TITLES[type] || type;
    },

    range() {
      return rangeOf(this.period, this.custom);
    },

    async load() {
      const seq = ++this.loadSeq;
      const { from, to } = this.range();
      this.error = '';
      this.loadJournal(from, to, seq);
      if (!this.selected.length) {
        this.data = null;
        return;
      }
      this.busy = true;
      try {
        const data = await this.$store.dispatch('statistics/query', {
          series: this.selected, from, to, points: 800, events: true,
        });
        if (seq !== this.loadSeq) return;
        this.data = { ...data, series: (data.series || []).map((s) => ({ ...s, title: this.titleOf(s), unit: s.unit || this.options.find((o) => o.key === s.key)?.unit || '' })) };
      } catch (e) {
        if (seq === this.loadSeq) this.error = e.message;
      } finally {
        if (seq === this.loadSeq) this.busy = false;
      }
    },

    async loadJournal(from, to, seq = this.loadSeq) {
      try {
        const r = await this.$store.dispatch('statistics/events', { from, to, types: this.eventTypes, limit: this.journalLimit });
        if (seq === this.loadSeq) this.journal = r.events || [];
      } catch (e) {
        logger.warn('[StatisticsScreen] журнал:', e.message);
      }
    },

    setPeriod(key) {
      this.period = key;
      this.viewId = null;
      if (key === 'custom' && !this.custom.from) {
        const d = (ms) => new Date(ms + 3 * 3600 * 1000).toISOString().slice(0, 10);
        this.custom = { from: d(Date.now() - 7 * 86400000), to: d(Date.now()) };
      }
      this.load();
    },

    toggleSeries(key, on) {
      this.selected = on ? [...this.selected, key].slice(0, MAX_SERIES) : this.selected.filter((k) => k !== key);
      this.viewId = null;
      this.load();
    },

    toggleEventType(type) {
      this.eventTypes = this.eventTypes.includes(type) ? this.eventTypes.filter((t) => t !== type) : [...this.eventTypes, type];
      const { from, to } = this.range();
      this.loadJournal(from, to);
    },

    more() {
      this.journalLimit += 200;
      const { from, to } = this.range();
      this.loadJournal(from, to);
    },

    openView(v) {
      this.viewId = v.id;
      this.selected = [...v.series];
      this.period = v.period || 'day';
      this.viewTitle = v.title;
      this.load();
    },

    async saveView() {
      const title = this.viewTitle.trim();
      const existing = this.views.find((v) => v.title === title);
      const id = existing?.id || `v${Date.now().toString(36)}`;
      try {
        await this.$store.dispatch('statistics/save', {
          action: 'view',
          configData: { id, title, series: this.selected, period: this.period === 'custom' ? 'day' : this.period },
        });
        this.viewId = id;
        this.$store.dispatch('popup/show', { message: `График «${title}» сохранён`, type: 'success', duration: 2000 });
      } catch (e) {
        this.error = e.message;
      }
    },

    async deleteView() {
      try {
        await this.$store.dispatch('statistics/save', { action: 'deleteView', configData: { id: this.viewId } });
        this.viewId = null;
      } catch (e) {
        this.error = e.message;
      }
    },

    async setEvent(key, on) {
      try {
        await this.$store.dispatch('statistics/save', { action: 'events', configData: { [key]: on } });
      } catch (e) {
        this.$store.dispatch('popup/show', { message: e.message, type: 'error', duration: 4000 });
      }
    },

    async setRegulator(id, on) {
      try {
        await this.$store.dispatch('statistics/save', { action: 'regulator', configData: { id, enabled: on } });
      } catch (e) {
        this.$store.dispatch('popup/show', { message: e.message, type: 'error', duration: 4000 });
      }
    },
  },
};
</script>
