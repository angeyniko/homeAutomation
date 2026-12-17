<!-- components/MessageToasts.vue -->
<!-- Карточки новых оповещений (store/modules/messages.js) в правом верхнем углу, свежие сверху.
     Не блокируют экран. «Тревога» висит, пока её не закроют, остальные закрываются сами.
     Нажатие на текст — журнал «Сообщения». Подключается в App.vue. -->
<template>
  <div class="message-toasts" aria-live="polite">
    <div
      v-for="m in toasts"
      :key="m.id"
      class="message-toast"
      :class="`message-toast--${m.severity}`"
      :role="m.severity === 'alarm' ? 'alert' : 'status'"
      data-test="toast"
    >
      <div class="message-toast-body" role="button" tabindex="0" @click="openLog" @keydown.enter="openLog">
        <div class="message-toast-head">
          <span class="message-severity">{{ label(m.severity) }}</span>
          <span class="message-time">{{ time(m.time) }}</span>
        </div>
        <p v-if="m.title" class="message-title">{{ m.title }}</p>
        <p class="message-text">{{ m.message }}</p>
      </div>
      <button class="message-toast-close" aria-label="Закрыть" data-test="toast-close" @click="hide(m.id)">×</button>
    </div>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import { SEVERITIES } from '@/store/modules/messages';

export default {
  name: 'MessageToasts',
  computed: {
    ...mapGetters('messages', ['toasts']),
  },
  methods: {
    label: (s) => SEVERITIES[s]?.label || s,
    time: (t) => new Date(t).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' }),
    hide(id) {
      this.$store.dispatch('messages/hideToast', id);
    },
    openLog() {
      if (this.$route?.name !== 'Messages') this.$router.push('/messages');
    },
  },
};
</script>
