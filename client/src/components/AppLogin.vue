<!-- components/AppLogin.vue -->
<template>
  <!-- Оформление — как у остальных экранов: шапка с заголовком и оранжевой линией, плашка .settings-group -->
  <!-- Тема фона — та же, что на остальных экранах (выбор хранится в браузере: appearance) -->
  <div class="app login-page" :class="bgThemeClass" :style="bgCustomStyle">
    <header class="header">
      <div class="header-top">
        <div class="icon header-spacer"></div>
        <div class="header-center">
          <h2>Авторизация</h2>
        </div>
        <div class="icon header-spacer"></div>
      </div>
      <p class="header-divider"></p>
    </header>

    <div class="settings-container login-container">
      <div class="settings-group login-card">
        <h1 class="settings-group-title">Вход в систему</h1>
        <form class="login-form" @submit.prevent="login">
          <label class="login-field">
            <span>Имя пользователя</span>
            <input
              ref="usernameInput"
              type="text"
              placeholder="Имя пользователя"
              required
              autocomplete="username"
              autocapitalize="none"
              spellcheck="false"
              :disabled="loading"
            />
          </label>
          <label class="login-field">
            <span>Пароль</span>
            <input
              ref="passwordInput"
              type="password"
              placeholder="Пароль"
              required
              autocomplete="current-password"
              :disabled="loading"
            />
          </label>
          <button type="submit" class="scenario-button scenario-button--primary login-submit" :disabled="loading">
            {{ loading ? 'Вход…' : 'Вход' }}
          </button>
        </form>
        <p v-if="error" class="error login-error" role="alert">{{ error }}</p>
        <p class="login-status" data-test="login-status">
          <span class="profile-status" :class="isConnected ? 'profile-status--on' : 'profile-status--off'"></span>
          <span v-if="isConnected">сервер на связи</span>
          <span v-else class="warning">Нет соединения с сервером — идёт подключение…</span>
        </p>
      </div>
      <p class="login-version" data-test="login-version">версия {{ appVersion }}</p>
    </div>
  </div>
</template>

<script>
import logger from '../store/modules/logger.js';

// Допускаем только внутренние пути ('/foo'), но не '//evil.com' и не 'https://…'
function safeRedirect(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? path : '/';
}

export default {
  name: 'AppLogin',

  data() {
    return {
      appVersion: process.env.VUE_APP_VERSION || '—',
      error: '',
      loading: false,
      redirectTimer: null,
    };
  },

  computed: {
    bgThemeClass() {
      return this.$store.getters['appearance/bgThemeClass'];
    },
    bgCustomStyle() {
      return this.bgThemeClass === 'bg-theme--color'
        ? { '--custom-bg-color': this.$store.getters['appearance/customColor'] }
        : {};
    },
    // Реактивный флаг (раньше проверялся readyState, который Vue не отслеживает)
    isConnected() {
      return this.$store.getters['websocket/isConnected'];
    },
  },

  mounted() {
    this.$refs.usernameInput?.focus();
  },

  beforeUnmount() {
    clearTimeout(this.redirectTimer);
  },

  methods: {
    async login() {
      if (this.loading) return;
      this.error = '';
      this.loading = true;

      try {
        const username = this.$refs.usernameInput.value.trim().toLowerCase();
        const password = this.$refs.passwordInput.value;
        if (!username || !password) throw new Error('Введите логин и пароль');

        // auth/login сам поднимет соединение при необходимости.
        // Конфигурацию и менеджер уставок загружает App.vue (watch на isAuthenticated).
        const userData = await this.$store.dispatch('auth/login', { username, password });
        logger.info('[AppLogin] вход:', userData.username, 'level', userData.userlevel);

        this.$store.dispatch('popup/show', {
          message: `Вход выполнен: ${userData.username}`,
          type: 'success',
          duration: 2000,
        });

        // Приоритет: принудительная смена пароля > redirectPath (из guard) > '/'
        // redirectPath при смене пароля не стираем — туда ChangePassword отправит после смены
        const forced = this.$store.getters['auth/mustChangePassword'];
        const target = forced ? '/change-password' : safeRedirect(localStorage.getItem('redirectPath'));
        if (!forced) localStorage.removeItem('redirectPath');

        this.redirectTimer = setTimeout(() => this.$router.push(target), 400);
      } catch (err) {
        this.error = this.mapErrorToText(err);
        logger.error('[AppLogin] ошибка входа:', err);
      } finally {
        this.loading = false;
      }
    },

    mapErrorToText(err) {
      const msg = err?.message || 'Ошибка авторизации';
      switch (err?.code) {
        case 'BAD_CREDENTIALS': return 'Неверный логин или пароль';
        case 'LOCKED':          return msg; // содержит «Повторите через N сек»
        case 'MISSING_FIELDS':  return 'Введите логин и пароль';
        case 'TIMEOUT':         return 'Сервер не отвечает. Проверьте соединение.';
        case 'NO_CONNECTION':   return 'Нет соединения с сервером';
        default:                return msg;
      }
    },
  },
};
</script>
