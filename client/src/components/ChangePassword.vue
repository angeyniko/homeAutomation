<!-- components/ChangePassword.vue -->
<!-- Смена своего пароля (/change-password, уровень 1). Оформление — как у страницы входа:
     шапка с заголовком, тема фона, форма в плашке.
     Два случая:
       • пароль временный (auth/mustChangePassword) — гард маршрутов не пускает никуда, кроме этой страницы;
         «назад» нет, есть «Выйти»; после смены — на сохранённый redirectPath или главную;
       • смена по желанию (кнопка в «Профиле») — «назад» в профиль, после смены — туда же.
     Сервер (auth/changePassword) проверяет текущий пароль и длину нового, выдаёт новый токен и
     отзывает сессии на других устройствах. -->
<template>
  <div class="app login-page" :class="bgThemeClass" :style="bgCustomStyle">
    <header class="header">
      <div class="header-top">
        <div v-if="!forced" class="icon" data-test="back" title="Назад в профиль" @click="goBack">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="19" y1="12" x2="5" y2="12"></line>
            <polyline points="12 19 5 12 12 5"></polyline>
          </svg>
        </div>
        <div v-else class="icon header-spacer"></div>
        <div class="header-center">
          <h2>Смена пароля</h2>
        </div>
        <div class="icon header-spacer"></div>
      </div>
      <p class="header-divider"></p>
    </header>

    <div class="settings-container login-container">
      <div class="settings-group login-card">
        <h1 class="settings-group-title">{{ forced ? 'Задайте свой пароль' : 'Новый пароль' }}</h1>
        <p v-if="forced" class="login-note" data-test="forced-note">
          Сейчас у учётной записи «{{ username }}» временный пароль (пароль по умолчанию). Чтобы продолжить,
          задайте свой — или оставьте текущий: введите его и нажмите «Оставить текущий пароль».
        </p>

        <form class="login-form" novalidate @submit.prevent="submit">
          <label class="login-field">
            <span>Текущий пароль</span>
            <input v-model="oldPassword" :type="inputType" autocomplete="current-password"
              data-test="old" :disabled="loading" />
          </label>
          <label class="login-field">
            <span>Новый пароль</span>
            <input v-model="newPassword" :type="inputType" autocomplete="new-password"
              data-test="new" :disabled="loading" />
          </label>
          <label class="login-field">
            <span>Повторите новый пароль</span>
            <input v-model="repeatPassword" :type="inputType" autocomplete="new-password"
              data-test="repeat" :disabled="loading" />
          </label>

          <ul class="password-rules" data-test="rules">
            <li :class="ruleClass(lengthOk)">не короче {{ minLength }} символов</li>
            <li v-if="!forced" :class="ruleClass(differsOk)">отличается от текущего</li>
            <li :class="ruleClass(repeatOk)">повтор совпадает</li>
          </ul>

          <label class="password-show">
            <input v-model="show" type="checkbox" data-test="show" />
            <span>Показать пароли</span>
          </label>

          <button type="submit" class="scenario-button scenario-button--primary login-submit"
            data-test="submit" :disabled="loading || !canSubmit">
            {{ loading ? 'Сохранение…' : 'Сменить пароль' }}
          </button>
          <!-- Временный пароль можно оставить: достаточно ввести текущий -->
          <button v-if="forced" type="button" class="scenario-button login-submit" data-test="keep"
            :disabled="loading || !oldPassword" @click="keep">
            Оставить текущий пароль
          </button>
        </form>

        <p v-if="error" class="error login-error" role="alert" data-test="error">{{ error }}</p>
        <p class="login-note login-note--muted">
          После смены пароля вход на других устройствах потребуется заново.
        </p>
      </div>

      <div v-if="forced" class="scenario-buttons password-logout">
        <button type="button" class="scenario-button" data-test="logout" :disabled="loading" @click="logout">Выйти</button>
      </div>
    </div>
  </div>
</template>

<script>
import logger from '@/store/modules/logger';

// Внутренний путь ('/foo'), но не '//evil.com' и не 'https://…' — как в AppLogin
function safeRedirect(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && path !== '/change-password' ? path : '/';
}

export default {
  name: 'ChangePassword',

  data() {
    return {
      oldPassword: '',
      newPassword: '',
      repeatPassword: '',
      show: false,
      loading: false,
      error: '',
    };
  },

  computed: {
    forced() {
      return this.$store.getters['auth/mustChangePassword'];
    },
    username() {
      return this.$store.state.auth?.user?.username || '';
    },
    minLength() {
      return this.$store.getters['service/passwordMinLength'] || 8;
    },
    bgThemeClass() {
      return this.$store.getters['appearance/bgThemeClass'];
    },
    bgCustomStyle() {
      return this.bgThemeClass === 'bg-theme--color'
        ? { '--custom-bg-color': this.$store.getters['appearance/customColor'] }
        : {};
    },
    inputType() {
      return this.show ? 'text' : 'password';
    },
    lengthOk() {
      return this.newPassword.length >= this.minLength;
    },
    differsOk() {
      return this.newPassword.length > 0 && this.newPassword !== this.oldPassword;
    },
    repeatOk() {
      return this.repeatPassword.length > 0 && this.repeatPassword === this.newPassword;
    },
    canSubmit() {
      // Временный пароль можно оставить тем же (пароль по умолчанию): отличие требуется только при смене по желанию
      return this.oldPassword.length > 0 && this.lengthOk && (this.forced || this.differsOk) && this.repeatOk;
    },
  },

  methods: {
    ruleClass(ok) {
      return ok ? 'password-rule password-rule--ok' : 'password-rule';
    },

    submit() {
      if (this.loading || !this.canSubmit) return;
      const same = this.newPassword === this.oldPassword;
      this.save(this.newPassword, same
        ? 'Пароль оставлен прежним. На других устройствах потребуется войти заново.'
        : 'Пароль изменён. На других устройствах потребуется войти заново.');
    },

    // Оставить текущий (временный) пароль: тот же пароль как новый — сервер снимает пометку «временный»
    keep() {
      if (this.loading || !this.oldPassword) return;
      this.save(this.oldPassword, 'Пароль оставлен прежним. На других устройствах потребуется войти заново.');
    },

    async save(newPassword, okMessage) {
      this.error = '';
      this.loading = true;
      const wasForced = this.forced;
      try {
        await this.$store.dispatch('auth/changePassword', {
          oldPassword: this.oldPassword,
          newPassword,
        });
        this.$store.dispatch('popup/show', { message: okMessage, type: 'success', duration: 3000 });
        let target = '/profile';
        if (wasForced) {
          target = safeRedirect(localStorage.getItem('redirectPath'));
          localStorage.removeItem('redirectPath');
        }
        this.oldPassword = this.newPassword = this.repeatPassword = '';
        this.$router.push(target);
      } catch (err) {
        this.error = this.mapError(err);
        logger.warn('[ChangePassword] - submit -', err?.code || err?.message);
      } finally {
        this.loading = false;
      }
    },

    mapError(err) {
      switch (err?.code) {
        case 'BAD_PASSWORD':  return 'Текущий пароль неверен';
        case 'WEAK_PASSWORD': return err.message || `Пароль должен быть не короче ${this.minLength} символов`;
        case 'NO_SESSION':
        case 'TOKEN_REVOKED': return 'Сессия завершена — войдите заново';
        case 'TIMEOUT':       return 'Сервер не отвечает. Проверьте соединение.';
        case 'NO_CONNECTION': return 'Нет соединения с сервером';
        default:              return err?.message || 'Не удалось сменить пароль';
      }
    },

    goBack() {
      this.$router.push('/profile');
    },

    async logout() {
      await this.$store.dispatch('auth/logout');
      this.$router.push('/login');
    },
  },
};
</script>
