<!-- components/SetpointScreen.vue -->
<!-- Полноэкранная панель изменения значения (уставка, часы/минуты расписания, порог и т.п.).
     Подключается в MainView.vue; сам рендерится в <body> через Teleport.
     Вид — дуговая шкала (270°): дуга от минимума до уставки, отметка текущего значения, под шкалой −/+
     и строка состояния («Нагрев до уставки»). Значение меняется кнопками −/+ или круговым свайпом по шкале.
     Вкл/выкл (реле, освещение): кнопок −/+ нет — переключение нажатием на круг (или Enter / пробел). -->
<template>
  <Teleport to="body">
    <div
      v-if="visible"
      class="setpoint-screen"
      :class="[tone, { 'is-desktop': !mobile }]"
      role="dialog"
      aria-modal="true"
      :aria-label="`${roomTitle} — ${paramTitle}`"
      @wheel.prevent="onWheel"
    >
      <!-- Шапка -->
      <div class="setpoint-header">
        <div class="setpoint-titles">
          <span class="setpoint-room">{{ roomTitle }}</span>
          <span class="setpoint-param">{{ paramTitle }}</span>
        </div>
        <button
          type="button"
          class="setpoint-close"
          aria-label="Закрыть"
          @click="$emit('close')"
        >✕</button>
      </div>

      <!-- Центральный блок: дуговая шкала (270°), под ней −/+ и строка состояния -->
      <div class="setpoint-center-area">
        <!-- Шкала: круговой свайп; у вкл/выкл — переключатель -->
        <div
          ref="ring"
          class="setpoint-dial"
          :class="{ 'is-toggle': isBoolean, 'is-on': isBoolean && currentValue === true }"
          :role="isBoolean ? 'switch' : null"
          :aria-checked="isBoolean ? String(currentValue) : null"
          :aria-label="isBoolean ? `${paramTitle}: ${displayValue}. Нажмите, чтобы переключить` : null"
          :tabindex="isBoolean ? 0 : null"
          data-test="setpoint-ring"
          @keydown.enter.prevent="onRingClick"
          @keydown.space.prevent="onRingClick"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @pointercancel="onPointerUp"
          @click.self="onRingClick"
        >
          <svg class="setpoint-arc" viewBox="0 0 300 300" aria-hidden="true">
            <circle class="setpoint-arc-track" cx="150" cy="150" :r="ARC_R" :stroke-dasharray="`${ARC_LEN} ${ARC_FULL}`" transform="rotate(135 150 150)" />
            <circle class="setpoint-arc-value" cx="150" cy="150" :r="ARC_R" :stroke-dasharray="`${progressLen} ${ARC_FULL}`" transform="rotate(135 150 150)" />
            <circle v-if="actualMark" class="setpoint-arc-actual" :cx="actualMark.x" :cy="actualMark.y" r="8" data-test="setpoint-actual-mark" />
          </svg>

          <div class="setpoint-dial-center">
            <span class="setpoint-dial-label">{{ isBoolean ? 'Состояние' : 'Уставка' }}</span>
            <div class="setpoint-value-row">
              <span class="setpoint-value-large">{{ displayValue }}</span>
              <span v-if="unit && !isBoolean" class="setpoint-unit-large">{{ unit }}</span>
            </div>
            <div v-if="hasActual" class="setpoint-actual-small" data-test="setpoint-actual">
              <span class="setpoint-actual-label">сейчас</span> <b>{{ actualText }}<span v-if="unit && !isBoolean" class="unit">{{ unit }}</span></b>
            </div>
          </div>

          <template v-if="!isBoolean">
            <span class="setpoint-dial-limit is-low">{{ limitText(low) }}</span>
            <span class="setpoint-dial-limit is-high">{{ limitText(high) }}</span>
          </template>
        </div>

        <!-- Кнопки −/+ только в мобильном режиме; на ПК — колесо, стрелки ↑↓ и перетаскивание по шкале -->
        <div v-if="mobile && !isBoolean" class="setpoint-buttons">
          <button
            type="button"
            class="setpoint-btn minus"
            aria-label="Уменьшить"
            :disabled="atLow"
            @click="changeValue(-1)"
          >−</button>
          <button
            type="button"
            class="setpoint-btn plus"
            aria-label="Увеличить"
            :disabled="atHigh"
            @click="changeValue(1)"
          >+</button>
        </div>

        <p v-if="statusText" class="setpoint-status" data-test="setpoint-status">{{ statusText }}</p>
      </div>

      <p v-if="!mobile || isBoolean" class="setpoint-hint" data-test="setpoint-hint">
        {{ isBoolean ? 'Нажмите на круг, чтобы переключить' : 'Колесо мыши, стрелки ↑ ↓ или перетаскивание по кругу' }}
      </p>
    </div>
  </Teleport>
</template>

<script>
import { getTone } from '@/utils/tone';
import { setScrollLock, unlockScroll } from '@/utils/scrollLock';

const ANGLE_THRESHOLD = 20; // градусов поворота на один шаг
const WHEEL_THRESHOLD = 50; // накопленный deltaY на один шаг (один «щелчок» колеса ≈ 100)

// Шкала: окружность r=130 в поле 300×300, видимая дуга — 270° (снизу открыта), начало — 135°
const ARC_R = 130;
const ARC_FULL = 2 * Math.PI * ARC_R;
const ARC_LEN = ARC_FULL * 0.75;
const ARC_START = 135;

// Значение приходит из store/сервера в разном виде: число, boolean, 'ON'/'OFF', числовая строка
function normalizeValue(raw) {
  if (typeof raw === 'boolean' || typeof raw === 'number') return raw;
  if (raw === 'ON') return true;
  if (raw === 'OFF') return false;
  if (typeof raw === 'string' && raw.trim() !== '' && !Number.isNaN(Number(raw))) return Number(raw);
  return null;
}

function decimalsOf(step) {
  const part = String(step).split('.')[1];
  return part ? Math.min(part.length, 4) : 0;
}

export default {
  name: 'SetpointScreen',
  emits: ['close', 'update-value'],

  props: {
    visible: { type: Boolean, default: true },
    // true — мобильный режим (кнопки −/+, свайп); false — ПК (колесо, стрелки, перетаскивание)
    mobile: { type: Boolean, default: true },
    roomTitle: { type: String, default: '' },
    paramTitle: { type: String, default: '' },
    setPoint: { type: [Number, Boolean, String], default: null },
    actualValue: { type: [Number, String, Boolean], default: null },
    unit: { type: String, default: '' },
    // null/undefined (лимиты ещё не рассчитаны) → значения по умолчанию, см. computed
    limHigh: { type: Number, default: null },
    limLow: { type: Number, default: null },
    limStep: { type: Number, default: null },
  },

  data() {
    return {
      currentValue: normalizeValue(this.setPoint),
      isDragging: false,
      lastAngle: 0,
      accumulatedAngle: 0,
      wheelAccumulator: 0,
      centerX: 0,
      centerY: 0,
      // Геометрия шкалы для шаблона (постоянная)
      ARC_R,
      ARC_FULL: ARC_FULL.toFixed(1),
      ARC_LEN: ARC_LEN.toFixed(1),
    };
  },

  computed: {
    // Лимиты с защитой: null раньше превращался в 0 и «схлопывал» диапазон
    high() { return Number.isFinite(this.limHigh) ? this.limHigh : 100; },
    low()  { return Number.isFinite(this.limLow) ? this.limLow : 0; },
    step() { return this.limStep > 0 ? this.limStep : 1; },

    // Тон как на плашке: уставка выше факта — жёлтый, ниже — синий
    tone() {
      return getTone(this.currentValue, this.actualValue);
    },

    isBoolean() {
      return typeof this.currentValue === 'boolean';
    },
    hasActual() {
      return this.actualValue !== null && this.actualValue !== undefined && this.actualValue !== '';
    },
    // Фактическое значение: у вкл/выкл — ON/OFF (приходит и как true/false, и как 'ON'/'OFF')
    actualText() {
      const v = normalizeValue(this.actualValue);
      if (typeof v === 'boolean') return v ? 'ON' : 'OFF';
      return this.actualValue;
    },
    // Доля шкалы (0…1) для значения
    range() { return this.high > this.low ? this.high - this.low : 1; },
    progressLen() {
      if (this.isBoolean) return (this.currentValue ? ARC_LEN : 0).toFixed(1);
      if (this.currentValue === null) return '0';
      return (this.fraction(this.currentValue) * ARC_LEN).toFixed(1);
    },
    // Отметка текущего значения на шкале (только число)
    actualMark() {
      if (this.isBoolean) return null;
      const v = normalizeValue(this.actualValue);
      if (typeof v !== 'number') return null;
      const a = (ARC_START + this.fraction(v) * 270) * Math.PI / 180;
      return { x: (150 + ARC_R * Math.cos(a)).toFixed(1), y: (150 + ARC_R * Math.sin(a)).toFixed(1) };
    },
    atLow() { return typeof this.currentValue === 'number' && this.currentValue <= this.low; },
    atHigh() { return typeof this.currentValue === 'number' && this.currentValue >= this.high; },
    // Строка под кнопками: температура — нагрев/охлаждение, остальное — выше/ниже текущего
    statusText() {
      if (this.isBoolean || this.currentValue === null || !this.hasActual) return '';
      const cur = normalizeValue(this.actualValue);
      if (typeof cur !== 'number') return '';
      const temp = /°\s*C/i.test(this.unit);
      if (this.tone === 'is-warm') return temp ? 'Нагрев до уставки' : 'Уставка выше текущего';
      if (this.tone === 'is-cool') return temp ? 'Охлаждение до уставки' : 'Уставка ниже текущего';
      return 'Уставка достигнута';
    },
    displayValue() {
      if (this.currentValue === null) return '—';
      if (this.isBoolean) return this.currentValue ? 'ON' : 'OFF';
      return Number(this.currentValue).toFixed(decimalsOf(this.step));
    },
  },

  watch: {
    // Открыт — страница под панелью не прокручивается и не показывает полосу прокрутки
    visible: {
      immediate: true,
      handler(open) { setScrollLock(this, open); },
    },
    // Родитель — источник истины (в том числе при откате неудачной отправки)
    setPoint(newVal) {
      this.currentValue = normalizeValue(newVal);
    },
  },

  mounted() {
    window.addEventListener('keydown', this.onKeydown);
  },

  beforeUnmount() {
    window.removeEventListener('keydown', this.onKeydown);
    unlockScroll(this);
  },

  methods: {
    fraction(v) {
      return Math.min(1, Math.max(0, (Number(v) - this.low) / this.range));
    },
    limitText(v) {
      return `${Number(v.toFixed(decimalsOf(this.step)))}${this.unit && /°/.test(this.unit) ? '°' : ''}`;
    },

    onKeydown(event) {
      switch (event.key) {
        case 'Escape':
          this.$emit('close');
          break;
        case 'ArrowUp':
        case 'ArrowRight':
          event.preventDefault();
          this.changeValue(1);
          break;
        case 'ArrowDown':
        case 'ArrowLeft':
          event.preventDefault();
          this.changeValue(-1);
          break;
        default:
      }
    },

    // Колесо мыши / трекпад: накапливаем delta, чтобы трекпад не «улетал» за один жест
    onWheel(event) {
      let delta = event.deltaY;
      if (event.deltaMode === 1) delta *= 33;       // строки → пиксели (Firefox)
      else if (event.deltaMode === 2) delta *= 100; // страницы
      this.wheelAccumulator += delta;

      while (this.wheelAccumulator <= -WHEEL_THRESHOLD) { // прокрутка вверх → больше
        this.changeValue(1);
        this.wheelAccumulator += WHEEL_THRESHOLD;
      }
      while (this.wheelAccumulator >= WHEEL_THRESHOLD) {
        this.changeValue(-1);
        this.wheelAccumulator -= WHEEL_THRESHOLD;
      }
    },

    // Клик по самому кольцу (не по кнопкам): переключает булево значение (актуально для ПК)
    onRingClick() {
      if (this.isBoolean) this.changeValue(1);
    },

    changeValue(direction) {
      if (this.isBoolean) {
        this.currentValue = !this.currentValue;
        this.$emit('update-value', this.currentValue);
        return;
      }
      if (this.currentValue === null) return;

      let val = Number(this.currentValue) + this.step * direction;
      if (val > this.high) val = this.high;
      if (val < this.low) val = this.low;
      val = Number(val.toFixed(decimalsOf(this.step)));

      if (val === this.currentValue) return; // упёрлись в границу — не шлём лишнее
      this.currentValue = val;
      this.$emit('update-value', val);
    },

    // ── Круговой свайп ──────────────────────────────────────────────
    // Центр кольца считается при КАЖДОМ касании. Раньше он вычислялся только в watcher
    // на `visible`, но компонент создаётся уже с visible=true — watcher не срабатывал,
    // центр оставался (0, 0), и угол считался относительно угла экрана.
    updateCenter() {
      const el = this.$refs.ring;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      this.centerX = rect.left + rect.width / 2;
      this.centerY = rect.top + rect.height / 2;
    },

    onPointerDown(event) {
      if (this.isBoolean) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      this.updateCenter();
      this.isDragging = true;
      this.accumulatedAngle = 0;
      this.lastAngle = this.getAngle(event);
      // Курсор может выйти за кольцо — продолжаем получать события
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* не критично */ }
    },

    onPointerMove(event) {
      if (!this.isDragging) return;

      const currentAngle = this.getAngle(event);
      let delta = currentAngle - this.lastAngle;

      // переход через границу 180 / −180
      if (delta > 180) delta -= 360;
      if (delta < -180) delta += 360;

      this.accumulatedAngle += delta;
      this.lastAngle = currentAngle;

      while (this.accumulatedAngle >= ANGLE_THRESHOLD) {
        this.changeValue(1);
        this.accumulatedAngle -= ANGLE_THRESHOLD;
      }
      while (this.accumulatedAngle <= -ANGLE_THRESHOLD) {
        this.changeValue(-1);
        this.accumulatedAngle += ANGLE_THRESHOLD;
      }
    },

    onPointerUp() {
      this.isDragging = false;
    },

    getAngle(point) {
      return Math.atan2(point.clientY - this.centerY, point.clientX - this.centerX) * (180 / Math.PI);
    },
  },
};
</script>
