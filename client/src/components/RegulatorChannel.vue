<!-- components/RegulatorChannel.vue -->
<!-- Канал регулятора (нагрев или охлаждение) в редакторе: выключатель (реле, питание), уставка
     устройства с алгоритмом (передать / сдвиг по отклонению / ПИ) и режим устройства при включении.
     Черновик канала — { enabled, switch, target, mode } (utils/regulatorModel.js, toEditor). -->
<template>
  <section class="settings-group scenario-section" :data-test="`channel-${channelKey}`">
    <label class="notification-switch">
      <input :checked="channel.enabled" type="checkbox" data-test="enabled" @change="set({ enabled: $event.target.checked })" />
      <span class="notification-switch-track" aria-hidden="true"></span>
      <span class="settings-group-title">{{ title }}</span>
    </label>
    <p class="notification-hint">{{ hint }}</p>

    <template v-if="channel.enabled">
      <!-- Выключатель -->
      <div class="scenario-option">
        <label class="scenario-check">
          <input :checked="!!channel.switch" type="checkbox" data-test="use-switch" @change="toggleSwitch($event.target.checked)" />
          Включать и выключать (реле, питание)
        </label>
        <ScenarioPointSelect
          v-if="channel.switch"
          :model-value="channel.switch"
          :options="switches"
          :label="`${title}: выключатель`"
          placeholder="Выберите выключатель"
          data-test="switch"
          @update:model-value="set({ switch: $event })"
        />
      </div>

      <!-- Уставка устройства -->
      <div class="scenario-option">
        <label class="scenario-check">
          <input :checked="!!channel.target" type="checkbox" data-test="use-target" @change="toggleTarget($event.target.checked)" />
          Задавать уставку устройству (термостат, кондиционер)
        </label>
        <template v-if="channel.target">
          <ScenarioPointSelect
            :model-value="channel.target.point"
            :options="targets"
            :label="`${title}: уставка устройства`"
            placeholder="Выберите уставку устройства"
            data-test="target"
            @update:model-value="setTarget({ point: $event })"
          />
          <div class="notification-chips">
            <button
              v-for="a in algorithms"
              :key="a.value"
              type="button"
              class="notification-chip"
              :class="{ active: channel.target.algorithm === a.value }"
              :data-test="`alg-${a.value}`"
              @click="setTarget({ algorithm: a.value })"
            >{{ a.label }}</button>
          </div>
          <p class="notification-hint">{{ algorithmHint }}</p>
          <div class="notification-row">
            <span>от</span>
            <input :value="channel.target.min" type="number" step="0.5" aria-label="Уставка устройства от" data-test="min" @input="setTarget({ min: num($event) })" />
            <span>до</span>
            <input :value="channel.target.max" type="number" step="0.5" aria-label="Уставка устройства до" data-test="max" @input="setTarget({ max: num($event) })" />
            <span>шаг</span>
            <input :value="channel.target.step" type="number" min="0.1" step="0.1" aria-label="Шаг" data-test="step" @input="setTarget({ step: num($event) })" />
          </div>
          <div v-if="channel.target.algorithm !== 'follow'" class="notification-row">
            <span>коэффициент</span>
            <input :value="channel.target.gain" type="number" min="0.1" max="10" step="0.1" aria-label="Коэффициент" data-test="gain" @input="setTarget({ gain: num($event) })" />
            <span>не больше чем на</span>
            <input :value="channel.target.maxStep" type="number" min="0.1" step="0.5" aria-label="Изменение за раз" data-test="max-step" @input="setTarget({ maxStep: num($event) })" />
            <span>за раз</span>
            <template v-if="channel.target.algorithm === 'pi'">
              <span>интегрирование, мин</span>
              <input :value="channel.target.integralMin" type="number" min="1" max="1440" step="1" aria-label="Время интегрирования" data-test="ti" @input="setTarget({ integralMin: num($event) })" />
            </template>
          </div>
        </template>
      </div>

      <!-- Режим устройства -->
      <div class="scenario-option">
        <label class="scenario-check">
          <input :checked="!!channel.mode" type="checkbox" data-test="use-mode" @change="toggleMode($event.target.checked)" />
          При включении переключить режим устройства (кондиционер: «холод»)
        </label>
        <div v-if="channel.mode" class="notification-row">
          <ScenarioPointSelect
            :model-value="channel.mode.point"
            :options="modes"
            :label="`${title}: режим устройства`"
            placeholder="Выберите параметр режима"
            data-test="mode-point"
            @update:model-value="set({ mode: { ...channel.mode, point: $event } })"
          />
          <input
            :value="channel.mode.value"
            class="scenario-text"
            type="text"
            maxlength="64"
            placeholder="Значение, например cool"
            aria-label="Значение режима"
            data-test="mode-value"
            @input="set({ mode: { ...channel.mode, value: $event.target.value } })"
          />
        </div>
      </div>
    </template>
  </section>
</template>

<script>
import ScenarioPointSelect from './ScenarioPointSelect.vue';
import { ALGORITHMS, TARGET_DEFAULTS, switchesOf, targetsOf, modePointsOf } from '@/utils/regulatorModel';

const EMPTY = { room: '', item: '' };

export default {
  name: 'RegulatorChannel',
  components: { ScenarioPointSelect },
  props: {
    channelKey: { type: String, required: true },
    title: { type: String, required: true },
    hint: { type: String, default: '' },
    channel: { type: Object, required: true },
    options: { type: Array, required: true },
  },
  emits: ['update'],

  data() {
    return { algorithms: ALGORITHMS };
  },

  computed: {
    switches() {
      return switchesOf(this.options);
    },
    targets() {
      return targetsOf(this.options);
    },
    modes() {
      return modePointsOf(this.options);
    },
    algorithmHint() {
      return (ALGORITHMS.find((a) => a.value === this.channel.target?.algorithm) || ALGORITHMS[0]).hint;
    },
  },

  methods: {
    num(e) {
      const v = e.target.value;
      return v === '' ? null : Number(v);
    },
    set(patch) {
      this.$emit('update', { ...this.channel, ...patch });
    },
    setTarget(patch) {
      this.set({ target: { ...this.channel.target, ...patch } });
    },
    toggleSwitch(on) {
      this.set({ switch: on ? { ...EMPTY } : null });
    },
    toggleTarget(on) {
      this.set({ target: on ? { ...TARGET_DEFAULTS, point: { ...EMPTY } } : null });
    },
    toggleMode(on) {
      this.set({ mode: on ? { point: { ...EMPTY }, value: this.channelKey === 'cool' ? 'cool' : 'heat' } : null });
    },
  },
};
</script>
