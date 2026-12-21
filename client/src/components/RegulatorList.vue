<!-- components/RegulatorList.vue -->
<!-- Экран «Регулирование» (/regulators, просмотр — уровень 2, правка — 3): регуляторы объекта с
     состоянием работы (измерено → действующая уставка · нагрев / охлаждение / в зоне), включение,
     новый регулятор из шаблона, сезон и периоды суток объекта (settings).
     Регуляторы выполняет сервер (docs/regulators.md); состояние — get/scenariosState раз в 15 с. -->
<template>
  <div class="scenario-page">
    <div class="scenario-toolbar">
      <h3>Регулирование</h3>
      <button v-if="canEdit" type="button" class="notification-chip" :class="{ active: showTemplates }" data-test="new" @click="showTemplates = !showTemplates">
        + Новый
      </button>
    </div>

    <p class="notification-hint" data-test="season-line">
      Сезон: <b>{{ seasonText }}</b><span v-if="settings.season === 'auto'"> (авто по датчику улицы)</span>
    </p>

    <section v-if="showTemplates" class="settings-group scenario-section" data-test="templates">
      <h3 class="settings-group-title">Что регулируем</h3>
      <div class="scenario-templates">
        <button
          v-for="t in templates"
          :key="t.key"
          type="button"
          class="scenario-template"
          :data-test="`template-${t.key}`"
          @click="create(t.key)"
        >
          <span class="scenario-template-title">{{ t.title }}</span>
          <span class="notification-hint">{{ t.hint }}</span>
        </button>
      </div>
    </section>

    <p v-if="!loaded" class="notification-hint">Загрузка…</p>
    <p v-else-if="!list.length" class="notification-hint" data-test="empty">
      Регуляторов пока нет.<template v-if="canEdit"> Нажмите «+ Новый» и выберите, что регулировать.</template>
    </p>

    <div
      v-for="reg in list"
      :key="reg.id"
      class="settings-group scenario-card"
      :class="{ 'scenario-card--off': reg.enabled === false }"
      :role="canEdit ? 'button' : undefined"
      :tabindex="canEdit ? 0 : undefined"
      :data-test="`regulator-${reg.id}`"
      @click="open(reg.id)"
      @keydown.enter="open(reg.id)"
    >
      <div class="scenario-card-head">
        <span class="scenario-card-title">{{ reg.title }}</span>
        <span class="notification-hint">{{ roomTitle(reg.room) }}</span>
        <span v-if="reg.mode === 'test'" class="scenario-badge scenario-badge--test">Тест</span>
        <label v-if="canEdit" class="notification-switch scenario-card-switch" @click.stop>
          <input
            type="checkbox"
            :checked="reg.enabled !== false"
            :disabled="busy === reg.id"
            :aria-label="`Регулятор «${reg.title}» ${reg.enabled !== false ? 'включён' : 'выключен'}`"
            data-test="toggle"
            @change="toggle(reg, $event.target.checked)"
          />
          <span class="notification-switch-track" aria-hidden="true"></span>
        </label>
      </div>
      <p
        class="regulator-state"
        :class="stateClass(reg)"
        data-test="state"
      >{{ state(reg).line }}</p>
      <p v-if="errorsOf(reg.id)" class="notification-error" data-test="invalid">Не работает: {{ errorsOf(reg.id).join('; ') }}</p>
      <p v-for="(line, i) in describe(reg)" :key="i" class="scenario-card-line">{{ line }}</p>
      <!-- График работы (статистика, если включена на сервере): не записывается — сначала включить запись -->
      <button
        v-if="statEnabled"
        type="button"
        class="notification-add"
        :data-test="`chart-${reg.id}`"
        @click.stop="openChart(reg)"
      >{{ regulatorOn(reg.id) ? '📈 График' : '📈 Записывать работу и показать график' }}</button>
    </div>

    <!-- Сезон и периоды суток -->
    <section v-if="loaded && canEdit" class="settings-group scenario-section">
      <h3 class="settings-group-title scenario-collapse" data-test="settings" @click="toggleSettings">
        Сезон и периоды суток {{ showSettings ? '▾' : '▸' }}
      </h3>
      <template v-if="showSettings && form">
        <div class="scenario-option">
          <span>Сезон объекта</span>
          <div class="notification-chips">
            <button
              v-for="s in seasons"
              :key="s.value"
              type="button"
              class="notification-chip"
              :class="{ active: form.season === s.value }"
              :title="s.hint"
              :data-test="`season-${s.value}`"
              @click="form.season = s.value"
            >{{ s.label }}</button>
          </div>
          <p class="notification-hint">{{ seasonHint }}</p>
        </div>
        <template v-if="form.season === 'auto'">
          <div class="scenario-option">
            <span>Датчик улицы</span>
            <ScenarioPointSelect v-model="form.autoPoint" :options="sensorOptions" label="Датчик улицы" data-test="season-point" />
          </div>
          <div class="scenario-option">
            <span>Зима, пока на улице ниже</span>
            <input v-model.number="form.heatBelow" type="number" step="0.5" aria-label="Зима ниже" data-test="heat-below" />
          </div>
          <div class="scenario-option">
            <span>Лето, когда на улице выше</span>
            <input v-model.number="form.coolAbove" type="number" step="0.5" aria-label="Лето выше" data-test="cool-above" />
          </div>
        </template>

        <div class="scenario-option">
          <span>Периоды суток (для смещения уставок)</span>
          <div v-for="(p, i) in form.periods" :key="i" class="regulator-period-row" :data-test="`period-${i}`">
            <input v-model="p.title" type="text" maxlength="40" aria-label="Название периода" />
            <input v-model="p.from" type="time" aria-label="Начало" />
            <span>—</span>
            <input v-model="p.to" type="time" aria-label="Конец" />
            <button type="button" class="notification-remove" :aria-label="`Удалить период ${p.title}`" @click="form.periods.splice(i, 1)">✕</button>
          </div>
          <button v-if="form.periods.length < 8" type="button" class="notification-add" data-test="add-period" @click="addPeriod">+ Период</button>
        </div>
        <div class="scenario-option">
          <span>Пауза регуляторов после ручного управления</span>
          <DurationInput v-model="form.manualOverrideSec" :default-unit="60" label="Пауза после ручного управления" />
        </div>
        <p v-if="settingsError" class="notification-error" role="alert" data-test="settings-error">{{ settingsError }}</p>
        <button type="button" class="scenario-button scenario-button--primary" :disabled="busy === 'settings'" data-test="save-settings" @click="saveSettings">
          Сохранить
        </button>
      </template>
    </section>

    <p class="notification-hint scenario-footnote">
      Регуляторы выполняет сервер: каждую минуту (свой период у каждого) сравнивает измерение с уставкой и управляет
      устройствами. Новый регулятор создаётся в режиме «Тест» — проверьте строку состояния и переключите на «Работает».
    </p>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import DurationInput from './DurationInput.vue';
import ScenarioPointSelect from './ScenarioPointSelect.vue';
import { pointOptions, refOf } from '@/utils/scenarioModel';
import { regulatorKeys } from '@/utils/statisticsModel';
import {
  TEMPLATES, SEASONS, SEASON_AUTO, SEASON_TEXT, sensorsOf, describeRegulator, describeState,
} from '@/utils/regulatorModel';
import logger from '@/store/modules/logger.js';

const POLL_MS = 15000;
const EDIT_LEVEL = 3;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export default {
  name: 'RegulatorList',
  components: { DurationInput, ScenarioPointSelect },
  emits: [],

  data() {
    return {
      showTemplates: false,
      showSettings: false,
      form: null,
      settingsError: '',
      busy: null,
      templates: TEMPLATES,
      seasons: [...SEASONS, SEASON_AUTO],
      timer: null,
    };
  },

  computed: {
    ...mapGetters(['dID', 'level']),
    ...mapGetters('config', ['getConfig']),
    ...mapGetters('sortParams', ['getSensorTitle', 'getUnit']),
    ...mapGetters('regulators', ['loaded', 'list', 'settings', 'stateOf', 'errorsOf', 'runtime']),
    ...mapGetters('statistics', { statEnabled: 'enabled', regulatorOn: 'regulatorOn' }),

    canEdit() {
      return (this.level || 0) >= EDIT_LEVEL;
    },
    config() {
      return this.getConfig(this.dID) || {};
    },
    points() {
      return pointOptions(this.config, { titleOf: this.getSensorTitle, unitOf: this.getUnit });
    },
    sensorOptions() {
      return sensorsOf(this.points);
    },
    seasonText() {
      const s = this.runtime?.season || (this.settings.season === 'auto' ? null : this.settings.season);
      return s ? SEASON_TEXT[s] || s : '—';
    },
    seasonHint() {
      const s = this.seasons.find((x) => x.value === this.form?.season);
      return s ? `${s.label}: ${s.hint}.` : '';
    },
  },

  created() {
    this.$store.dispatch('regulators/request').catch((e) => logger.warn('[RegulatorList] запрос регуляторов:', e.message));
    if (this.statEnabled) this.$store.dispatch('statistics/request').catch((e) => logger.warn('[RegulatorList] статистика:', e.message));
    this.poll();
    this.timer = setInterval(this.poll, POLL_MS);
  },

  beforeUnmount() {
    clearInterval(this.timer);
  },

  methods: {
    poll() {
      this.$store.dispatch('regulators/requestState').catch((e) => logger.warn('[RegulatorList] состояние:', e.message));
    },
    roomTitle(room) {
      return this.config[room]?.title || room;
    },
    describe(reg) {
      return describeRegulator(reg, this.points, this.settings);
    },
    state(reg) {
      return describeState(this.stateOf(reg.id) || (reg.enabled === false ? { enabled: false } : null), reg.kind);
    },
    stateClass(reg) {
      const s = this.state(reg);
      return {
        'regulator-state--heat': s.demand === 'heat',
        'regulator-state--cool': s.demand === 'cool',
        'regulator-state--problem': s.problem,
      };
    },
    open(id) {
      if (this.canEdit) this.$router.push(`/regulators/${encodeURIComponent(id)}`);
    },
    async openChart(reg) {
      if (!this.regulatorOn(reg.id)) {
        try {
          await this.$store.dispatch('statistics/save', { action: 'regulator', configData: { id: reg.id, enabled: true } });
        } catch (e) {
          this.$store.dispatch('popup/show', { message: e.message, type: 'error', duration: 4000 });
          return;
        }
      }
      this.$router.push({ path: '/statistics', query: { series: regulatorKeys(reg.id).join(',') } });
    },
    create(key) {
      this.$router.push({ path: '/regulators/new', query: { template: key } });
    },

    async toggle(reg, enabled) {
      this.busy = reg.id;
      try {
        await this.$store.dispatch('regulators/save', { action: 'enable', configData: { id: reg.id, enabled } });
      } catch (e) {
        this.$store.dispatch('popup/show', { message: e.message, type: 'error', duration: 4000 });
      } finally {
        this.busy = null;
      }
    },

    toggleSettings() {
      this.showSettings = !this.showSettings;
      if (!this.showSettings) return;
      const s = this.settings;
      this.form = {
        season: s.season,
        autoPoint: s.seasonAuto?.point ? { ...s.seasonAuto.point } : refOf(this.sensorOptions.find((p) => /out|ul|street/i.test(p.item)) || null),
        heatBelow: s.seasonAuto?.heatBelow ?? 12,
        coolAbove: s.seasonAuto?.coolAbove ?? 20,
        periods: (s.periods || []).map((p) => ({ ...p })),
        manualOverrideSec: s.manualOverrideSec,
      };
      this.settingsError = '';
    },
    addPeriod() {
      const n = this.form.periods.length + 1;
      this.form.periods.push({ id: `p${Date.now().toString(36)}`, title: `Период ${n}`, from: '12:00', to: '14:00' });
    },
    validateSettings(f) {
      for (const p of f.periods) {
        if (!String(p.title || '').trim()) return 'У периода нет названия';
        if (!TIME_RE.test(p.from) || !TIME_RE.test(p.to)) return `Период «${p.title}»: время ЧЧ:ММ`;
        if (p.from === p.to) return `Период «${p.title}»: начало и конец совпадают`;
      }
      if (f.season === 'auto') {
        if (!f.autoPoint?.room || !f.autoPoint?.item) return 'Сезон «Авто»: выберите датчик улицы';
        if (!(f.heatBelow <= f.coolAbove)) return 'Сезон «Авто»: порог зимы не выше порога лета';
      }
      return '';
    },
    async saveSettings() {
      const f = this.form;
      this.settingsError = this.validateSettings(f);
      if (this.settingsError) return;
      this.busy = 'settings';
      try {
        await this.$store.dispatch('regulators/save', {
          action: 'settings',
          configData: {
            ...this.settings,
            season: f.season,
            seasonAuto: f.season === 'auto' ? { point: { room: f.autoPoint.room, item: f.autoPoint.item }, heatBelow: f.heatBelow, coolAbove: f.coolAbove } : null,
            periods: f.periods.map((p) => ({ id: p.id, title: p.title.trim(), from: p.from, to: p.to })),
            manualOverrideSec: f.manualOverrideSec ?? 0,
          },
        });
        this.$store.dispatch('popup/show', { message: 'Сезон и периоды сохранены', type: 'success', duration: 2000 });
      } catch (e) {
        this.settingsError = e.message;
      } finally {
        this.busy = null;
      }
    },
  },
};
</script>
