<!-- components/AlertConditions.vue -->
<!-- Когда оповещение действует: интервалы времени суток, периоды календаря, режимы работы.
     Общий блок экранов NotificationScreen (уведомление параметра) и CameraAlertScreen (движение в кадре).
     v-model: { intervals, periods, modes } — каждое изменение отдаёт новую копию. disabled — только просмотр. -->
<template>
  <!-- Интервалы контроля (время суток) -->
  <section class="notification-section">
    <h3>Интервалы контроля</h3>
    <p v-if="!value.intervals.length" class="notification-hint">Не заданы — круглые сутки.</p>
    <div v-for="(iv, i) in value.intervals" :key="`iv-${i}`" class="notification-row">
      <input :value="iv.from" type="time" aria-label="С" :disabled="disabled" @input="setTime(i, 'from', $event.target.value)" />
      <span>—</span>
      <input :value="iv.to" type="time" aria-label="По" :disabled="disabled" @input="setTime(i, 'to', $event.target.value)" />
      <button v-if="!disabled" type="button" class="notification-remove" aria-label="Удалить интервал" @click="update((v) => v.intervals.splice(i, 1))">✕</button>
    </div>
    <button v-if="!disabled" type="button" class="notification-add" data-test="add-interval" @click="update((v) => v.intervals.push({ from: '08:00', to: '20:00' }))">+ Интервал</button>
  </section>

  <!-- Периоды контроля (календарь) -->
  <section class="notification-section">
    <h3>Периоды контроля</h3>
    <p v-if="!value.periods.length" class="notification-hint">Не заданы — круглый год.</p>
    <div v-for="(p, i) in value.periods" :key="`p-${i}`" class="notification-period">
      <div class="notification-row">
        <span class="notification-period-title">{{ periodTitles[p.type] }}</span>
        <button v-if="!disabled" type="button" class="notification-remove" aria-label="Удалить период" @click="update((v) => v.periods.splice(i, 1))">✕</button>
      </div>
      <div v-if="p.type === 'dates'" class="notification-row">
        <input :value="p.from" type="date" aria-label="С даты" :disabled="disabled" @input="setPeriod(i, 'from', $event.target.value)" />
        <span>—</span>
        <input :value="p.to" type="date" aria-label="По дату" :disabled="disabled" @input="setPeriod(i, 'to', $event.target.value)" />
      </div>
      <div v-else-if="p.type === 'monthDays'" class="notification-chips notification-chips--grid">
        <button
          v-for="d in 31"
          :key="d"
          type="button"
          class="notification-chip small"
          :class="{ active: p.days.includes(d) }"
          :disabled="disabled"
          @click="toggleDay(i, d)"
        >{{ d }}</button>
      </div>
      <div v-else class="notification-chips">
        <button
          v-for="(name, idx) in weekDays"
          :key="name"
          type="button"
          class="notification-chip"
          :class="{ active: p.days.includes(idx + 1) }"
          :disabled="disabled"
          @click="toggleDay(i, idx + 1)"
        >{{ name }}</button>
      </div>
    </div>
    <div v-if="!disabled" class="notification-chips">
      <button type="button" class="notification-add" data-test="add-dates" @click="addPeriod('dates')">+ Даты</button>
      <button type="button" class="notification-add" data-test="add-monthDays" @click="addPeriod('monthDays')">+ Числа месяца</button>
      <button type="button" class="notification-add" data-test="add-weekDays" @click="addPeriod('weekDays')">+ Дни недели</button>
    </div>
  </section>

  <!-- Режимы работы (docs/modes.md): оповещение действует, только когда включены все выбранные -->
  <section class="notification-section">
    <h3>Режимы работы</h3>
    <div class="notification-chips">
      <button
        v-for="m in modes"
        :key="m.id"
        type="button"
        class="notification-chip"
        :class="{ active: value.modes.includes(m.id) }"
        :data-test="`nmode-${m.id}`"
        :disabled="disabled"
        @click="update((v) => { v.modes = toggleModeList(v.modes, m.id); })"
      >{{ m.icon }} {{ m.title }}</button>
    </div>
    <p class="notification-hint" data-test="modes-hint">{{ hint }}</p>
  </section>
</template>

<script>
import { MODES } from '@/utils/modes';
import { WEEK_DAYS, PERIOD_TITLES, today, clone, toggleMode, modesHint } from '@/utils/alertConditions';

export default {
  name: 'AlertConditions',

  props: {
    modelValue: { type: Object, required: true },
    disabled: { type: Boolean, default: false },
  },
  emits: ['update:modelValue'],

  data() {
    return { weekDays: WEEK_DAYS, periodTitles: PERIOD_TITLES, modes: MODES };
  },

  computed: {
    value() {
      const v = this.modelValue || {};
      return { intervals: v.intervals || [], periods: v.periods || [], modes: v.modes || [] };
    },
    hint() {
      return modesHint(this.value.modes);
    },
  },

  methods: {
    toggleModeList: toggleMode,

    // Изменение — над копией, наружу уходит новый объект
    update(fn) {
      const next = clone(this.value);
      fn(next);
      this.$emit('update:modelValue', next);
    },

    setTime(i, key, val) {
      this.update((v) => { v.intervals[i][key] = val; });
    },

    setPeriod(i, key, val) {
      this.update((v) => { v.periods[i][key] = val; });
    },

    addPeriod(type) {
      this.update((v) => v.periods.push(type === 'dates' ? { type, from: today(), to: today() } : { type, days: [] }));
    },

    toggleDay(i, day) {
      this.update((v) => {
        const days = v.periods[i].days;
        const at = days.indexOf(day);
        if (at >= 0) days.splice(at, 1);
        else days.push(day);
        days.sort((a, b) => a - b);
      });
    },
  },
};
</script>
