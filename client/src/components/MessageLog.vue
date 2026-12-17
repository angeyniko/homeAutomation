<!-- components/MessageLog.vue -->
<!-- Журнал «Сообщения» (/messages, уровень 1): оповещения Node-RED и служб сервера, новые сверху.
     Сервер помнит последние сообщения в памяти (NOTIFY_HISTORY_SIZE): после его перезапуска
     журнал начинается заново. При открытии всё отмечается прочитанным. -->
<template>
  <div class="message-page">
    <div class="message-filter" role="group" aria-label="Показывать">
      <button
        v-for="f in filters"
        :key="f.key"
        type="button"
        class="notification-chip small-chip"
        :class="{ active: filter === f.key }"
        :data-test="`filter-${f.key}`"
        @click="filter = f.key"
      >{{ f.label }}</button>
    </div>

    <p v-if="!loaded" class="notification-hint">Загрузка…</p>
    <p v-else-if="!shown.length" class="notification-hint" data-test="empty">
      {{ list.length ? 'Нет сообщений с такой важностью.' : 'Сообщений пока нет.' }}
    </p>

    <div
      v-for="m in shown"
      :key="m.id"
      class="settings-group message-item"
      :class="[`message-item--${m.severity}`, { 'message-item--new': unreadIds.has(m.id) }]"
      data-test="message"
    >
      <div class="message-toast-head">
        <span class="message-severity">{{ label(m.severity) }}</span>
        <span class="message-time">{{ time(m.time) }}</span>
      </div>
      <p v-if="m.title" class="message-title">{{ m.title }}</p>
      <p class="message-text">{{ m.message }}</p>
      <p v-if="place(m)" class="notification-hint">{{ place(m) }}</p>
    </div>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import { SEVERITIES } from '@/store/modules/messages';

export default {
  name: 'MessageLog',
  data() {
    return {
      filter: 'all',
      unreadIds: new Set(), // непрочитанные на момент открытия — выделены до ухода со страницы
      filters: [
        { key: 'all', label: 'Все' },
        { key: 'warning', label: 'Внимание и тревоги' },
        { key: 'alarm', label: 'Тревоги' },
      ],
    };
  },
  computed: {
    ...mapGetters('messages', ['list', 'loaded', 'isUnread']),
    ...mapGetters('config', ['getConfig']),
    ...mapGetters(['dID']),
    shown() {
      const min = this.filter === 'all' ? 0 : SEVERITIES[this.filter].rank;
      return this.list.filter((m) => SEVERITIES[m.severity].rank >= min);
    },
  },
  watch: {
    // Новые сообщения при открытом журнале — сразу прочитаны
    list() { this.markRead(); },
  },
  mounted() {
    this.$store.dispatch('messages/request')?.catch?.(() => {});
    this.markRead();
  },
  methods: {
    markRead() {
      for (const m of this.list) if (this.isUnread(m)) this.unreadIds.add(m.id);
      this.$store.dispatch('messages/markAllRead');
    },
    label: (s) => SEVERITIES[s]?.label || s,
    time: (t) => new Date(t).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }),
    place(m) {
      const room = m.room ? this.getConfig(this.dID)?.[m.room] : null;
      return [room?.title || m.room, m.item_name].filter(Boolean).join(' · ');
    },
  },
};
</script>
