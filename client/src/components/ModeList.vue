<!-- components/ModeList.vue -->
<!-- Экран «Режимы» (/modes; заголовок переключает «Сценарии ↔ Режимы»): режимы работы объекта
     (docs/modes.md) — Все дома, Охрана, Эко, Норма. Включить можно несколько, кроме взаимоисключающих
     пар: включение режима выключает его пару (это делает сервер). Ни одного режима — допустимо.
     У каждого режима — в каких сценариях он используется (условие «режим» или «НЕ режим»).
     Видят все; переключают — с уровня 2 (уровню 1 список сценариев недоступен). -->
<template>
  <div class="scenario-page mode-page">
    <p class="notification-hint mode-intro">
      Можно включить несколько режимов. Не включаются вместе: «Все дома» и «Охрана», «Эко» и «Норма» —
      включение одного выключает другой. Сценарии с условием «режим» срабатывают сразу при переключении.
    </p>

    <p v-if="!loaded" class="notification-hint">Загрузка…</p>

    <template v-else>
      <div
        v-for="m in modes"
        :key="m.id"
        class="settings-group mode-card"
        :class="{ 'mode-card--on': isActive(m.id) }"
        :data-test="`mode-${m.id}`"
      >
        <div class="mode-card-head">
          <span class="mode-card-icon" aria-hidden="true">{{ m.icon }}</span>
          <span class="mode-card-title">{{ m.title }}</span>
          <span v-if="isActive(m.id)" class="scenario-badge mode-badge-on">включён</span>
          <label class="notification-switch scenario-card-switch">
            <input
              type="checkbox"
              :checked="isActive(m.id)"
              :disabled="!canChange || busy !== null"
              :aria-label="`Режим «${m.title}» ${isActive(m.id) ? 'включён' : 'выключен'}`"
              data-test="toggle"
              @change="toggle(m, $event.target.checked)"
            />
            <span class="notification-switch-track" aria-hidden="true"></span>
          </label>
        </div>
        <p class="scenario-card-line">{{ m.hint }}</p>
        <p v-if="pairOf(m.id)" class="notification-hint" data-test="pair">Не вместе с «{{ pairOf(m.id) }}»</p>
        <p v-if="notifUsage[m.id].length" class="scenario-card-line" data-test="notif-usage">
          <b>Уведомления:</b> {{ notifUsage[m.id].join('; ') }}
        </p>

        <!-- Где используется -->
        <template v-if="showUsage">
          <button
            v-if="usage[m.id].length"
            type="button"
            class="mode-usage-toggle"
            :aria-expanded="String(expanded === m.id)"
            data-test="usage"
            @click="expanded = expanded === m.id ? null : m.id"
          >
            {{ usageText(usage[m.id].length) }} {{ expanded === m.id ? '▾' : '▸' }}
          </button>
          <p v-else class="notification-hint" data-test="usage-none">Не используется в сценариях</p>
          <ul v-if="expanded === m.id" class="mode-usage-list" data-test="usage-list">
            <li v-for="u in usage[m.id]" :key="u.id">
              <button type="button" class="mode-usage-link" :data-test="`usage-${u.id}`" @click="openScenario(u.id)">
                {{ u.title }}
              </button>
              <span class="notification-hint">{{ whenText[u.when] }}{{ u.enabled ? '' : ' · сценарий выключен' }}</span>
            </li>
          </ul>
        </template>
      </div>

      <p v-if="lastChange.at" class="notification-hint" data-test="last-change">
        Изменено {{ timeText(lastChange.at) }}{{ lastChange.by ? ` — ${lastChange.by}` : '' }}{{ sourceText(lastChange.source) }}
      </p>
      <p v-if="!canChange" class="notification-hint" data-test="readonly">Переключать режимы могут пользователи с уровня 2.</p>

      <!-- Журнал изменений -->
      <section v-if="history.length" class="settings-group scenario-section">
        <h3 class="settings-group-title scenario-collapse" data-test="history" @click="showHistory = !showHistory">
          Журнал изменений {{ showHistory ? '▾' : '▸' }}
        </h3>
        <ul v-if="showHistory" class="mode-history" data-test="history-list">
          <li v-for="(h, i) in history" :key="i">
            <span>{{ timeText(h.t) }}</span>
            <span>{{ historyText(h) }}</span>
            <span class="notification-hint">{{ h.by || '—' }}{{ sourceText(h.source) }}</span>
          </li>
        </ul>
      </section>
    </template>

    <p class="notification-hint scenario-footnote">
      Режимы хранятся на сервере и в Node-RED на объекте: после перезапуска или пропадания питания они
      восстанавливаются, а не сбрасываются. О включении и выключении охраны бот сообщает в Telegram;
      переключить режим можно и в боте: /mode.
    </p>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import { MODES, modesUsage, modeTitle, partnersOf } from '@/utils/modes';
import logger from '@/store/modules/logger.js';

const SOURCES = { app: 'приложение', telegram: 'Telegram', cli: 'консоль', default: 'по умолчанию' };
const CHANGE_LEVEL = 2;

export default {
  name: 'ModeList',
  emits: [],

  data() {
    return {
      modes: MODES,
      busy: null,
      expanded: null,
      showHistory: false,
      whenText: { on: 'при включённом режиме', off: 'при выключенном режиме', both: 'при включённом и выключенном' },
    };
  },

  computed: {
    ...mapGetters(['level']),
    ...mapGetters('modes', ['loaded', 'isActive', 'lastChange', 'history']),
    canChange() {
      return (this.level || 0) >= CHANGE_LEVEL;
    },
    // Список сценариев виден с уровня 2 (как экран «Сценарии»)
    showUsage() {
      return this.canChange;
    },
    usage() {
      return modesUsage(this.$store.getters['scenarios/list'] || []);
    },
    // Уведомления параметров с условием «режим»: { modeId: ['Гостиная · Движение', …] }
    notifUsage() {
      const res = Object.fromEntries(MODES.map((m) => [m.id, []]));
      const items = this.$store.getters['notifications/items'] || {};
      for (const it of Object.values(items)) {
        const name = [it.roomTitle || it.room, it.title || it.item].filter(Boolean).join(' · ');
        for (const id of it.modes || []) if (res[id]) res[id].push(name);
      }
      return res;
    },
  },

  created() {
    this.$store.dispatch('modes/request').catch((e) => logger.warn('[ModeList] запрос режимов:', e.message));
    if (this.showUsage) {
      this.$store.dispatch('scenarios/request').catch((e) => logger.warn('[ModeList] запрос сценариев:', e.message));
    }
  },

  methods: {
    pairOf(id) {
      return partnersOf(id).map(modeTitle).join(', ');
    },
    usageText(n) {
      const word = n % 10 === 1 && n % 100 !== 11 ? 'сценарии' : 'сценариях';
      return `Используется в ${n} ${word}`;
    },
    timeText(t) {
      return t ? new Date(t).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    },
    sourceText(src) {
      return src && SOURCES[src] ? ` (${SOURCES[src]})` : '';
    },
    historyText(h) {
      if (h.mode) return `${modeTitle(h.mode)} — ${h.on ? 'вкл' : 'выкл'}`;
      return (h.active || []).map(modeTitle).join(', ') || 'все выключены';
    },
    openScenario(id) {
      this.$router.push(`/scenarios/${encodeURIComponent(id)}`);
    },

    async toggle(m, on) {
      this.busy = m.id;
      try {
        const r = await this.$store.dispatch('modes/toggle', { mode: m.id, on });
        if (r && r.changed && r.delivered === 0) {
          this.$store.dispatch('popup/show', { message: 'Node-RED не подключён — режим применится при подключении', type: 'warning', duration: 4000 });
        }
      } catch (e) {
        this.$store.dispatch('popup/show', { message: e.message, type: 'error', duration: 4000 });
        // переключатель вернётся к состоянию сервера
        this.$store.dispatch('modes/request').catch(() => {});
      } finally {
        this.busy = null;
      }
    },
  },
};
</script>
