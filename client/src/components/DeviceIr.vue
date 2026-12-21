<!-- components/DeviceIr.vue -->
<!-- ИК-коды передатчика (/devices/:id/ir, уровень 3): коды из точек devices.json (ir) и выученные,
     обучение с пульта, проверка, удаление. Коды хранит Node-RED (ir_codes.json); команды идут через
     сервер (post/devicesIr), ход обучения приходит сам (response/devicesIr → store devices.ir). -->
<template>
  <div class="scenario-page device-page">
    <div class="scenario-toolbar">
      <button type="button" class="notification-chip" data-test="back" @click="$router.push('/devices')">← Устройства</button>
      <h3>ИК-коды</h3>
    </div>

    <p v-if="!loaded" class="notification-hint">Загрузка…</p>
    <p v-else-if="!device" class="notification-hint" data-test="not-found">Устройство «{{ deviceId }}» не найдено.</p>
    <p v-else-if="!device.ir" class="notification-hint" data-test="not-ir">
      «{{ device.title }}» — не ИК-передатчик. Добавьте ему «ir»: true в редакторе устройства (JSON).
    </p>

    <template v-else>
      <p class="notification-hint">{{ device.title }} · {{ device.topic }}</p>

      <div v-if="waiting" class="settings-group device-ir-wait" role="status" data-test="waiting">
        <strong>Нажмите кнопку на пульте для «{{ waiting.code }}», направив пульт на передатчик.</strong>
        <span class="notification-hint">Ожидание до {{ untilText }}.</span>
        <button type="button" class="notification-chip small-chip" data-test="cancel" @click="act('cancel')">Отмена</button>
      </div>
      <p v-if="message" class="notification-hint" role="status" data-test="message">{{ message }}</p>
      <ul v-if="error" class="device-errors" role="alert" data-test="error"><li>{{ error }}</li></ul>

      <section v-for="g in groups" :key="g.title" class="settings-group" :data-test="`group-${g.key}`">
        <h3 class="settings-group-title">{{ g.title }}</h3>
        <div v-for="c in g.codes" :key="c" class="device-ir-row" :data-test="`code-${c}`">
          <span class="device-ir-name">{{ c }}</span>
          <span class="device-ir-state" :class="{ 'device-ir-state--ok': learned.has(c) }" data-test="state">
            {{ learned.has(c) ? '✓ выучен' : 'не выучен' }}
          </span>
          <button type="button" class="notification-chip small-chip" data-test="learn" :disabled="Boolean(waiting)" @click="act('learn', c)">
            {{ learned.has(c) ? 'Переучить' : 'Выучить' }}
          </button>
          <button v-if="learned.has(c)" type="button" class="notification-chip small-chip" data-test="send" :disabled="Boolean(waiting)" @click="act('send', c)">
            Проверить
          </button>
          <button
            v-if="learned.has(c)"
            type="button"
            class="notification-remove"
            data-test="delete"
            :title="confirmDelete === c ? 'Нажмите ещё раз, чтобы удалить' : 'Удалить код'"
            @click="remove(c)"
          >{{ confirmDelete === c ? 'Точно?' : '×' }}</button>
        </div>
      </section>

      <section class="settings-group">
        <h3 class="settings-group-title">Другой код</h3>
        <p class="notification-hint">Имя — латиница, цифры, _ . - . Чтобы команда точки отправляла его, укажите имя в «ir» точки.</p>
        <div class="device-room-row">
          <input v-model.trim="newCode" class="device-input" placeholder="например, swing_on" aria-label="Имя кода" data-test="new-code" />
          <button type="button" class="notification-chip small-chip" data-test="learn-new" :disabled="Boolean(waiting)" @click="learnNew">Выучить</button>
        </div>
      </section>
    </template>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';

const CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const STATE_TEXT = {
  saved: (c) => `Код «${c}» выучен.`,
  sent: (c) => `Код «${c}» отправлен — проверьте устройство.`,
  deleted: (c) => `Код «${c}» удалён.`,
  cancelled: () => 'Обучение отменено.',
};

export default {
  name: 'DeviceIr',
  props: { deviceId: { type: String, required: true } },
  data() {
    return { newCode: '', localError: '', confirmDelete: null };
  },
  computed: {
    ...mapGetters('devices', ['loaded', 'manifest', 'ir', 'irError']),
    device() {
      return (this.manifest?.devices || []).find((d) => String(d.id) === this.deviceId) || null;
    },
    // Ответ Node-RED об этом устройстве
    last() {
      return this.ir && this.ir.device === this.deviceId ? this.ir : null;
    },
    learned() {
      return new Set(this.ir?.codes?.[this.deviceId] || []);
    },
    waiting() {
      return this.last?.state === 'waiting' ? this.last : null;
    },
    untilText() {
      const t = this.waiting?.until ? new Date(this.waiting.until) : null;
      return t && !Number.isNaN(t.getTime()) ? t.toLocaleTimeString('ru-RU') : '—';
    },
    message() {
      const fn = this.last && STATE_TEXT[this.last.state];
      return fn ? fn(this.last.code) : '';
    },
    error() {
      if (this.localError) return this.localError;
      if (this.irError) return this.irError.message;
      return this.last && ['timeout', 'error'].includes(this.last.state) ? this.last.error || 'Ошибка' : '';
    },
    // Коды по точкам (из «ir» точек), затем выученные без точки
    groups() {
      const out = [];
      const seen = new Set();
      for (const p of this.device?.points || []) {
        if (!Array.isArray(p.ir) || !p.ir.length) continue;
        p.ir.forEach((c) => seen.add(c));
        out.push({ key: p.item_name, title: p.item_name, codes: p.ir });
      }
      const extra = [...this.learned].filter((c) => !seen.has(c)).sort();
      if (extra.length) out.push({ key: 'extra', title: 'Без точки', codes: extra });
      return out;
    },
  },
  mounted() {
    this.$store.dispatch('devices/request')?.catch?.(() => {});
    this.act('list');
  },
  beforeUnmount() {
    if (this.waiting) this.act('cancel');
  },
  methods: {
    act(action, code) {
      this.localError = '';
      this.confirmDelete = null;
      const payload = action === 'list' ? { action } : { action, device: this.deviceId };
      if (code) payload.code = code;
      return this.$store.dispatch('devices/irAction', payload)?.catch?.((e) => { this.localError = e.message; });
    },
    remove(code) {
      if (this.confirmDelete !== code) {
        this.confirmDelete = code;
        return;
      }
      this.act('delete', code);
    },
    learnNew() {
      if (!CODE_RE.test(this.newCode)) {
        this.localError = 'Имя кода — латиница, цифры, _ . - (до 64 символов)';
        return;
      }
      this.act('learn', this.newCode);
      this.newCode = '';
    },
  },
};
</script>
