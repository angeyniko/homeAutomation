<!-- components/CameraAlertScreen.vue -->
<!-- Настройки камеры «что делать при движении в кадре» (полноэкранная панель в <body>, как NotificationScreen).
     Открывается иконкой 🔔 на карточке камеры (CameraGrid → cameraAlerts/openEditor).
     Действия: текстовое уведомление (канал: приложение / Telegram / оба), скриншот и видео (в Telegram).
     Условия — интервалы, периоды, режимы работы (общий блок AlertConditions): вне условий камера молчит.
     Закрытие (✕ или Esc) сохраняет изменения. Уровень ниже 2 — только просмотр.
     Формат — server/docs/camera-alerts.md. -->
<template>
  <Teleport to="body">
    <div
      v-if="editor.open && camera"
      ref="panel"
      tabindex="-1"
      class="setpoint-screen notification-screen camera-alert-screen"
      role="dialog"
      aria-modal="true"
      :aria-label="`Движение в кадре: ${camera.title}`"
      @keydown.esc="close"
    >
      <div class="setpoint-header">
        <div class="setpoint-titles">
          <span class="setpoint-room">{{ camera.title }}</span>
          <span class="setpoint-param">Движение в кадре</span>
        </div>
        <button type="button" class="setpoint-close" :aria-label="readonly ? 'Закрыть' : 'Сохранить и закрыть'" @click="close">✕</button>
      </div>

      <div class="notification-body camera-alert-body">
        <p v-if="readonly" class="notification-hint camera-alert-wide" data-test="readonly">Менять настройки может пользователь с уровнем доступа 2 и выше.</p>

        <div class="camera-alert-col">
        <section class="notification-section">
          <h3>При движении отправлять</h3>
          <div class="camera-alert-actions">
            <label v-for="a in actions" :key="a.key" class="notification-switch">
              <input v-model="form[a.key]" type="checkbox" :disabled="readonly" :data-test="`alert-${a.key}`" />
              <span class="notification-switch-track" aria-hidden="true"></span>
              <span>{{ a.label }}</span>
            </label>
          </div>
          <p class="notification-hint" data-test="actions-hint">{{ actionsHint }}</p>
        </section>

        <section v-if="form.notify" class="notification-section">
          <h3>Уведомление</h3>
          <input
            v-model="form.message"
            type="text"
            class="notification-message-input"
            maxlength="200"
            :disabled="readonly"
            placeholder="Своё сообщение, например: Кто-то у входа"
            data-test="alert-message"
          />
          <div class="notification-chips">
            <button
              v-for="c in channels"
              :key="c.value"
              type="button"
              class="notification-chip"
              :class="{ active: form.channel === c.value }"
              :disabled="readonly"
              :data-test="`channel-${c.value}`"
              @click="form.channel = c.value"
            >{{ c.label }}</button>
          </div>
        </section>
        </div>

        <div v-if="anyAction" class="camera-alert-col">
          <p class="notification-hint">Когда действует — вне этих условий камера ничего не отправляет:</p>
          <AlertConditions :modelValue="conditions" :disabled="readonly" @update:modelValue="setConditions" />
        </div>

        <p v-if="updatedText" class="notification-hint camera-alert-wide" data-test="updated">{{ updatedText }}</p>
        <p v-if="error" class="notification-error camera-alert-wide" role="alert">{{ error }}</p>
      </div>
    </div>
  </Teleport>
</template>

<script>
import { mapGetters } from 'vuex';
import { CHANNELS } from '@/store/modules/notifications';
import { clone, validateConditions } from '@/utils/alertConditions';
import AlertConditions from './AlertConditions.vue';
import logger from '@/store/modules/logger.js';

const CHANGE_LEVEL = 2;
const ACTIONS = [
  { key: 'notify', label: 'Уведомление' },
  { key: 'photo', label: 'Скриншот' },
  { key: 'video', label: 'Видео' },
];
const FIELDS = ['notify', 'photo', 'video', 'channel', 'message', 'modes', 'intervals', 'periods'];

export default {
  name: 'CameraAlertScreen',
  components: { AlertConditions },

  data() {
    return { form: null, initial: null, error: '', actions: ACTIONS, channels: CHANNELS };
  },

  computed: {
    ...mapGetters('cameraAlerts', ['editor', 'settingsOf']),
    ...mapGetters('video', ['cameras']),
    ...mapGetters(['level']),

    camera() {
      return this.form ? this.cameras.find((c) => c.id === this.editor.cameraId) || null : null;
    },
    readonly() {
      return (this.level || 0) < CHANGE_LEVEL;
    },
    anyAction() {
      return this.form.notify || this.form.photo || this.form.video;
    },
    conditions() {
      return { intervals: this.form.intervals, periods: this.form.periods, modes: this.form.modes };
    },
    actionsHint() {
      const f = this.form;
      if (!this.anyAction) return 'Всё выключено — при движении камера ничего не отправляет и видео не пишет.';
      const parts = [];
      if (f.notify) parts.push(f.channel === 'web' ? 'уведомление — в приложение' : f.channel === 'both' ? 'уведомление — в приложение и Telegram' : 'уведомление — в Telegram');
      if (f.photo) parts.push('скриншот — в Telegram сразу');
      if (f.video) parts.push('видеоклип — в Telegram после записи');
      return `${parts.join('; ')}.`;
    },
    updatedText() {
      const s = this.settingsOf(this.editor.cameraId);
      if (!s.updatedAt) return '';
      const at = new Date(s.updatedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
      return `Изменено: ${at}${s.updatedBy ? `, ${s.updatedBy}` : ''}`;
    },
  },

  watch: {
    'editor.open': {
      immediate: true,
      handler(open) {
        if (!open) {
          this.form = null;
          return;
        }
        const s = this.settingsOf(this.editor.cameraId);
        this.form = clone(Object.fromEntries(FIELDS.map((k) => [k, s[k]])));
        this.initial = clone(this.form);
        this.error = '';
        this.$nextTick(() => this.$refs.panel?.focus());
      },
    },
  },

  methods: {
    setConditions({ intervals, periods, modes }) {
      Object.assign(this.form, { intervals, periods, modes });
    },

    async close() {
      const cameraId = this.editor.cameraId;
      const changed = !this.readonly && JSON.stringify(this.form) !== JSON.stringify(this.initial);
      if (changed) {
        this.error = validateConditions(this.form);
        if (this.error) return;
      }
      const settings = clone(this.form);
      this.$store.dispatch('cameraAlerts/closeEditor');
      if (!changed) return;
      try {
        await this.$store.dispatch('cameraAlerts/save', { cameraId, settings });
      } catch (e) {
        logger.error('[CameraAlertScreen] сохранение:', e.message);
        this.$store.dispatch('popup/show', { message: `Настройки камеры не сохранены: ${e.message}`, type: 'error', duration: 3000 });
      }
    },
  },
};
</script>
