<!-- components/NotificationScreen.vue -->
<!-- Экран настройки уведомления параметра (клон SetpointScreen: полноэкранная панель в <body>).
     Открывается нажатием на иконку плашки (MainBody → notifications/openEditor).
     Переключатель «Уведомление»: ON — показать и задать условия; уже созданное — видно и правится.
     По умолчанию при включении: условие «≠», значение — текущее значение параметра, канал «Веб»;
     интервалы, периоды и камеры не выбраны. Условие и значение обязательны (без текущего
     значения экран не открывается — MainBody.openNotification).
     Закрытие (✕ или Esc) сохраняет: новое — action 'create', изменённое — 'edit',
     выключенное существующее — 'delete'. Неполные данные — сообщение, экран не закрывается.
     Локальный статус уведомления (обводка, «прочитано») экран не трогает: его меняет только
     событие сброса от сервера (notifications/handleEvent).
     Название параметра (уровень 3+): своё вместо стандартного — для всех пользователей объекта
     (плашки, сценарии, уведомления, Telegram); пусто — стандартное. Сохраняется при закрытии
     отдельно от уведомления (paramTitles/save, server/docs/param-titles.md).
     Формат — docs/notifications.md. -->
<template>
  <Teleport to="body">
    <div
      v-if="editor.open && target"
      ref="panel"
      tabindex="-1"
      class="setpoint-screen notification-screen"
      role="dialog"
      aria-modal="true"
      :aria-label="`Уведомление: ${target.roomTitle} — ${target.title}`"
      @keydown.esc="close"
    >
      <div class="setpoint-header">
        <div class="setpoint-titles">
          <span class="setpoint-room">{{ target.roomTitle }}</span>
          <span class="setpoint-param">{{ target.title }}</span>
        </div>
        <button type="button" class="setpoint-close" aria-label="Сохранить и закрыть" @click="close">✕</button>
      </div>

      <div class="notification-body">
        <section v-if="canRename" class="notification-section">
          <h3>Название параметра</h3>
          <input
            v-model="titleForm"
            type="text"
            class="notification-message-input"
            maxlength="60"
            :placeholder="defaultTitle"
            data-test="param-title"
          />
          <p class="notification-hint">Пусто — стандартное «{{ defaultTitle }}». Новое название увидят все пользователи объекта: плашки, сценарии, уведомления, Telegram.</p>
        </section>

        <label class="notification-switch">
          <input v-model="form.enabled" type="checkbox" data-test="enabled" />
          <span class="notification-switch-track" aria-hidden="true"></span>
          <span>Уведомление {{ form.enabled ? 'ON' : 'OFF' }}</span>
        </label>
        <p v-if="!form.enabled" class="notification-hint">
          {{ existing
            ? 'Выключено — при закрытии условие будет удалено на сервере. Обводка снимется, когда сервер пришлёт сброс.'
            : 'Включите, чтобы задать условие уведомления.' }}
        </p>

        <template v-if="form.enabled">
          <!-- Условие -->
          <section class="notification-section">
            <h3>Условие</h3>
            <div class="notification-chips">
              <button
                v-for="o in ops"
                :key="o.op"
                type="button"
                class="notification-chip"
                :class="{ active: form.op === o.op }"
                :title="o.label"
                :data-test="`op-${o.op}`"
                @click="form.op = o.op"
              >{{ o.sign }}</button>
            </div>
            <div class="notification-value">
              <template v-if="isBool">
                <button
                  v-for="b in [true, false]"
                  :key="String(b)"
                  type="button"
                  class="notification-chip"
                  :class="{ active: form.value === b }"
                  @click="form.value = b"
                >{{ b ? 'ON' : 'OFF' }}</button>
              </template>
              <template v-else>
                <button type="button" class="notification-step" aria-label="Уменьшить" @click="stepValue(-1)">−</button>
                <input v-model.number="form.value" type="number" step="any" inputmode="decimal" data-test="value" />
                <span v-if="target.unit" class="notification-unit">{{ target.unit }}</span>
                <button type="button" class="notification-step" aria-label="Увеличить" @click="stepValue(1)">+</button>
              </template>
            </div>
            <p class="notification-hint">Сейчас: {{ currentText }}</p>
          </section>

          <!-- Интервалы, периоды, режимы работы — общий блок с настройками камер -->
          <AlertConditions :modelValue="conditions" @update:modelValue="setConditions" />

          <!-- Своё сообщение: при срабатывании — первой строкой в приложении и Telegram -->
          <section class="notification-section">
            <h3>Своё сообщение</h3>
            <input
              v-model="form.message"
              type="text"
              class="notification-message-input"
              maxlength="200"
              placeholder="Например: Кто-то вошёл в дом"
              data-test="message"
            />
            <p class="notification-hint">Не задано — только стандартный текст «{{ target.roomTitle }} · {{ target.title }}: значение».</p>
          </section>

          <!-- Дополнительные данные: кадры камер -->
          <section class="notification-section">
            <h3>Снимок с камер</h3>
            <p v-if="!cameras.length" class="notification-hint">Камеры не настроены.</p>
            <div v-else class="notification-chips">
              <button
                v-for="cam in cameras"
                :key="cam.id"
                type="button"
                class="notification-chip"
                :class="{ active: form.cameras.includes(cam.id) }"
                @click="toggleCamera(cam.id)"
              >{{ cam.title }}</button>
            </div>
          </section>

          <!-- Канал оповещения -->
          <section class="notification-section">
            <h3>Канал оповещения</h3>
            <div class="notification-chips">
              <button
                v-for="c in channels"
                :key="c.value"
                type="button"
                class="notification-chip"
                :class="{ active: form.channel === c.value }"
                :data-test="`channel-${c.value}`"
                @click="form.channel = c.value"
              >{{ c.label }}</button>
            </div>
            <p class="notification-hint" data-test="channel-hint">{{ channelHint }}</p>
          </section>
        </template>

        <p v-if="error" class="notification-error" role="alert">{{ error }}</p>
      </div>
    </div>
  </Teleport>
</template>

<script>
import { mapGetters } from 'vuex';
import { OPS, CHANNELS } from '@/store/modules/notifications';
import { clone, validateConditions } from '@/utils/alertConditions';
import AlertConditions from './AlertConditions.vue';
import { TITLE_EDIT_LEVEL } from '@/store/modules/paramTitles';
import logger from '@/store/modules/logger.js';
import { setScrollLock, unlockScroll } from '@/utils/scrollLock';

// Значение с плашки: число или 'ON'/'OFF'
const asBool = (v) => (v === true || v === 'ON' ? true : v === false || v === 'OFF' ? false : null);

export default {
  name: 'NotificationScreen',
  components: { AlertConditions },

  data() {
    return {
      form: this.emptyForm(),
      initial: null,       // форма при открытии — чтобы не слать edit без изменений
      error: '',
      ops: OPS,
      channels: CHANNELS,
      titleForm: '',
      titleInitial: '',
    };
  },

  computed: {
    conditions() {
      const f = this.form;
      return { intervals: f.intervals, periods: f.periods, modes: f.modes };
    },
    // Куда уйдёт уведомление: «в приложении есть, в Telegram нет» — чаще всего канал «Веб»
    channelHint() {
      if (this.form.channel === 'web') return 'Только в приложении — в Telegram не отправляется.';
      return 'В Telegram — пользователям этого объекта, подключившим бота (Профиль → Telegram).';
    },
    ...mapGetters('notifications', ['editor', 'itemOf']),
    shown() {
      return Boolean(this.editor.open && this.target);
    },
    ...mapGetters('paramTitles', ['titleOf']),
    ...mapGetters('sortParams', ['getSensorTitle']),
    ...mapGetters(['level']),

    canRename() {
      return (this.level || 0) >= TITLE_EDIT_LEVEL;
    },
    // Стандартное название параметра (по ключу: dTemp02 → «Температура»)
    defaultTitle() {
      return this.target ? this.getSensorTitle(this.target.item) : '';
    },
    // Название для уведомления: новое своё, иначе стандартное, иначе как на плашке
    effectiveTitle() {
      if (!this.canRename) return this.target.title;
      return this.titleForm.trim() || this.defaultTitle || this.target.title;
    },
    ...mapGetters('video', ['cameras', 'camerasLoaded']),

    target() {
      return this.editor.target;
    },
    existing() {
      return this.target ? this.itemOf(this.target.id) : null;
    },
    isBool() {
      const cond = this.existing?.condition?.value;
      return typeof cond === 'boolean' || asBool(this.target?.value) !== null;
    },
    currentText() {
      const v = this.target?.value;
      if (v === null || v === undefined || v === '') return '—';
      return `${v}${this.target.unit && typeof v === 'number' ? ` ${this.target.unit}` : ''}`;
    },
  },

  beforeUnmount() {
    unlockScroll(this);
  },

  watch: {
    // Открыта — страница под панелью не прокручивается и не показывает полосу прокрутки
    shown: {
      immediate: true,
      handler(open) { setScrollLock(this, open); },
    },
    // Новое открытие — форма из существующего уведомления или по умолчанию
    'editor.open': {
      immediate: true,
      handler(open) {
        if (!open || !this.target) return;
        this.error = '';
        this.form = this.existing ? this.formFrom(this.existing) : this.emptyForm();
        this.initial = clone(this.form);
        this.titleForm = this.titleOf(this.target.room, this.target.section, this.target.item);
        this.titleInitial = this.titleForm;
        this.$nextTick(() => this.$refs.panel?.focus());
        if (!this.camerasLoaded) {
          this.$store.dispatch('video/requestCameras').catch((e) => logger.warn('[NotificationScreen] камеры:', e.message));
        }
      },
    },
  },

  methods: {
    emptyForm() {
      const v = this.target?.value;
      const b = asBool(v);
      // Условие по умолчанию — «не равно», значение — текущее значение параметра
      return {
        enabled: false,
        op: 'ne',
        value: b !== null ? b : (typeof v === 'number' ? v : ''),
        intervals: [],
        periods: [],
        cameras: [],
        modes: [],
        channel: 'web',
        message: '',
      };
    },

    formFrom(item) {
      return {
        enabled: true,
        op: item.condition.op,
        value: item.condition.value,
        intervals: clone(item.intervals || []),
        periods: clone(item.periods || []),
        cameras: [...(item.cameras || [])],
        modes: [...(item.modes || [])],
        channel: item.channel || 'web',
        message: item.message || '',
      };
    },

    stepValue(dir) {
      const v = Number(this.form.value) || 0;
      const step = Number.isInteger(v) ? 1 : 0.1;
      this.form.value = Math.round((v + dir * step) * 10) / 10;
    },

    setConditions({ intervals, periods, modes }) {
      Object.assign(this.form, { intervals, periods, modes });
    },

    toggleCamera(id) {
      const i = this.form.cameras.indexOf(id);
      if (i >= 0) this.form.cameras.splice(i, 1);
      else this.form.cameras.push(id);
    },

    // Текст ошибки или '' — данные можно отправлять
    validate() {
      const f = this.form;
      if (!OPS.some((o) => o.op === f.op)) return 'Выберите условие';
      if (this.isBool ? typeof f.value !== 'boolean' : (f.value === '' || f.value === null || !Number.isFinite(Number(f.value)))) {
        return 'Укажите значение условия';
      }
      return validateConditions(f);
    },

    configData() {
      const t = this.target;
      const f = this.form;
      return {
        group: t.group,
        room: t.room,
        section: t.section,
        item: t.item,
        roomTitle: t.roomTitle,
        title: this.effectiveTitle,
        unit: t.unit,
        condition: { op: f.op, value: this.isBool ? Boolean(f.value) : Number(f.value) },
        intervals: f.intervals,
        periods: f.periods,
        cameras: f.cameras,
        modes: f.modes,
        channel: f.channel,
        message: String(f.message || '').trim(),
      };
    },

    async close() {
      const t = this.target;
      let request = null;
      const newTitle = this.titleForm.trim();
      const titleChanged = this.canRename && newTitle !== this.titleInitial;
      if (this.form.enabled) {
        this.error = this.validate();
        if (this.error) return;
        const changed = titleChanged || JSON.stringify(this.form) !== JSON.stringify(this.initial);
        if (!this.existing) request = { action: 'create', configData: this.configData() };
        else if (changed) request = { action: 'edit', configData: this.configData() };
      } else if (this.existing) {
        request = { action: 'delete', configData: { room: t.room, section: t.section, item: t.item } };
      }

      this.$store.dispatch('notifications/closeEditor');
      if (request) {
        try {
          await this.$store.dispatch('notifications/save', request);
        } catch (e) {
          logger.error('[NotificationScreen] сохранение:', e.message);
          this.$store.dispatch('popup/show', { message: `Уведомление не сохранено: ${e.message}`, type: 'error', duration: 3000 });
        }
      }
      if (titleChanged) {
        try {
          await this.$store.dispatch('paramTitles/save', { room: t.room, section: t.section, item: t.item, title: newTitle });
        } catch (e) {
          logger.error('[NotificationScreen] название:', e.message);
          this.$store.dispatch('popup/show', { message: `Название не сохранено: ${e.message}`, type: 'error', duration: 3000 });
        }
      }
    },
  },
};
</script>
