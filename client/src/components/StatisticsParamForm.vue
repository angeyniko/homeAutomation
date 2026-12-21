<!-- components/StatisticsParamForm.vue -->
<!-- Как записывать один параметр для статистики (docs/statistics.md): не записывать / при изменении на …
     (и раз в N, если не меняется) / раз в N минут (среднее, последнее, минимум, максимум), по желанию —
     только пока выполняется условие (формат условий сценариев). Правка — уровень 2; уровень 1 видит текст. -->
<template>
  <div class="stat-form" :data-test="`stat-form-${room}-${item}`">
    <div class="scenario-card-head">
      <span class="scenario-card-title">{{ title }}</span>
      <span class="notification-hint">{{ summary }}</span>
    </div>

    <template v-if="canEdit">
      <div class="notification-chips">
        <button
          v-for="m in modes"
          :key="m.value"
          type="button"
          class="notification-chip"
          :class="{ active: form.mode === m.value }"
          :data-test="`mode-${m.value}`"
          @click="form.mode = m.value"
        >{{ m.label }}</button>
      </div>

      <template v-if="form.mode === 'change'">
        <label class="scenario-option">
          <span>Записывать, когда значение изменилось не меньше чем на{{ unit ? `, ${unit}` : '' }} (0 — любое изменение)</span>
          <input v-model.number="form.threshold" type="number" min="0" step="0.1" aria-label="Порог изменения" data-test="threshold" />
        </label>
        <div class="scenario-option">
          <span>Если не меняется — всё равно записывать раз в</span>
          <div class="notification-chips">
            <button
              v-for="h in heartbeats"
              :key="h"
              type="button"
              class="notification-chip small-chip"
              :class="{ active: form.heartbeatMin === h }"
              :data-test="`heartbeat-${h}`"
              @click="form.heartbeatMin = h"
            >{{ h ? minutesText(h) : 'не нужно' }}</button>
          </div>
        </div>
      </template>

      <template v-if="form.mode === 'interval'">
        <div class="scenario-option">
          <span>Раз в</span>
          <div class="notification-chips">
            <button
              v-for="m in intervals"
              :key="m"
              type="button"
              class="notification-chip small-chip"
              :class="{ active: form.intervalMin === m }"
              :data-test="`interval-${m}`"
              @click="form.intervalMin = m"
            >{{ minutesText(m) }}</button>
          </div>
        </div>
        <div class="scenario-option">
          <span>Значение за интервал</span>
          <div class="notification-chips">
            <button
              v-for="a in aggs"
              :key="a.value"
              type="button"
              class="notification-chip small-chip"
              :class="{ active: form.agg === a.value }"
              :data-test="`agg-${a.value}`"
              @click="form.agg = a.value"
            >{{ a.label }}</button>
          </div>
        </div>
      </template>

      <template v-if="form.mode !== 'off'">
        <label class="scenario-option scenario-option--inline">
          <input v-model="withCondition" type="checkbox" data-test="with-condition" />
          <span>Записывать только пока выполняется условие</span>
        </label>
        <ScenarioCondition
          v-if="withCondition && form.condition"
          root
          :node="form.condition"
          :options="options"
          @update="form.condition = $event"
        />
      </template>

      <p v-if="error" class="notification-error" role="alert" data-test="error">{{ error }}</p>
      <button type="button" class="scenario-button scenario-button--primary" :disabled="busy || !dirty" data-test="save" @click="save">
        Сохранить
      </button>
    </template>
  </div>
</template>

<script>
import ScenarioCondition from './ScenarioCondition.vue';
import {
  RULE_DEFAULTS, AGGS, INTERVALS, HEARTBEATS, describeRule, minutesText, ruleToServer,
} from '@/utils/statisticsModel';
import { cleanCondition, validateCondition } from '@/utils/scenarioModel';

const MODES = [
  { value: 'off', label: 'Не записывать' },
  { value: 'change', label: 'При изменении' },
  { value: 'interval', label: 'Раз в N минут' },
];

function formOf(rule) {
  const r = rule || {};
  const when = r.condition;
  return {
    mode: rule ? (r.mode || 'change') : 'off',
    threshold: r.threshold ?? RULE_DEFAULTS.threshold,
    heartbeatMin: r.heartbeatMin ?? RULE_DEFAULTS.heartbeatMin,
    intervalMin: r.intervalMin ?? RULE_DEFAULTS.intervalMin,
    agg: r.agg || RULE_DEFAULTS.agg,
    // Редактор условий работает с группой: одиночное условие оборачивается в «все»
    condition: when ? (when.all || when.any ? when : { all: [when] }) : null,
    request: r.request,
    title: r.title,
  };
}

export default {
  name: 'StatisticsParamForm',
  components: { ScenarioCondition },
  props: {
    room: { type: String, required: true },
    item: { type: String, required: true },
    title: { type: String, default: '' },
    unit: { type: String, default: '' },
    request: { type: String, default: '' },   // setpoints — уставка (у уставки и датчика бывают одинаковые имена)
    rule: { type: Object, default: null },
    options: { type: Array, default: () => [] },
    canEdit: { type: Boolean, default: false },
  },
  emits: ['saved'],

  data() {
    return {
      form: formOf(this.rule),
      withCondition: Boolean(this.rule?.condition),
      busy: false,
      error: '',
      modes: MODES,
      aggs: AGGS,
      intervals: INTERVALS,
      heartbeats: HEARTBEATS,
    };
  },

  computed: {
    summary() {
      return describeRule(this.rule, this.unit);
    },
    dirty() {
      return JSON.stringify(formOf(this.rule)) !== JSON.stringify({ ...this.form, condition: this.withCondition ? this.form.condition : null })
        || this.withCondition !== Boolean(this.rule?.condition);
    },
  },

  watch: {
    rule() {
      this.form = formOf(this.rule);
      this.withCondition = Boolean(this.rule?.condition);
    },
    withCondition(on) {
      if (on && !this.form.condition) this.form.condition = { all: [] };
    },
  },

  methods: {
    minutesText,
    async save() {
      this.error = '';
      let condition = null;
      if (this.form.mode !== 'off' && this.withCondition) {
        this.error = validateCondition(this.form.condition);
        if (this.error) return;
        condition = cleanCondition(this.form.condition);
      }
      this.busy = true;
      try {
        if (this.form.mode === 'off') {
          if (this.rule) await this.$store.dispatch('statistics/save', { action: 'deleteParam', configData: { room: this.room, item: this.item } });
        } else {
          const configData = ruleToServer(this.room, this.item, { ...this.form, request: this.form.request || this.request || undefined, condition });
          await this.$store.dispatch('statistics/save', { action: 'param', configData });
        }
        this.$store.dispatch('popup/show', { message: 'Запись статистики сохранена', type: 'success', duration: 2000 });
        this.$emit('saved');
      } catch (e) {
        this.error = e.message;
      } finally {
        this.busy = false;
      }
    },
  },
};
</script>
