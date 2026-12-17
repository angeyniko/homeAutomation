<!-- components/AppSettings.vue -->
<template>
  <div class="app-settings-page">
    <header class="header">
      <div class="header-top">
        <div class="icon" @click="goBack">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="19" y1="12" x2="5" y2="12"></line>
            <polyline points="12 19 5 12 12 5"></polyline>
          </svg>
        </div>
        <div class="header-center">
          <h2>Настройки</h2>
        </div>
        <div class="icon" style="visibility: hidden;"></div>
      </div>
      <p class="header-divider"></p>
    </header>

    <div class="body">
      <div class="settings-container">

        <!-- Блок: Версия сборки (vue.config.js: appVersion из package.json + коммит) -->
        <div class="settings-group settings-version" data-test="version">
          <h3 class="settings-group-title">Версия</h3>
          <div class="settings-version-value">
            <span>{{ appVersion }}</span>
            <span v-if="appCommit" class="settings-version-commit">сборка {{ appCommit }}</span>
          </div>
          <div v-if="serverVersion" class="settings-version-value" data-test="server-version">
            <span class="settings-version-commit">сервер {{ serverVersion }}</span>
          </div>
          <p v-if="versionMismatch" class="notification-hint warning" data-test="version-mismatch">
            Версии приложения и сервера различаются: обновите страницу (Ctrl+F5) или сообщите администратору —
            приложение, сервер и Node-RED обновляются вместе.
          </p>
        </div>

        <!-- Блок: Тема оформления -->
        <div class="settings-group">
          <h3 class="settings-group-title">Тема оформления</h3>
          <div class="settings-options">
            <label 
              v-for="(label, key) in themes" 
              :key="key" 
              class="settings-radio-label"
            >
              <input 
                type="radio" 
                name="bgTheme" 
                :value="key" 
                :checked="bgTheme === key"
                @change="updateTheme(key)"
              />
              {{ label }}
            </label>

            <!-- Палитра цветов (появляется только если выбрана тема "Свой цвет") -->
            <div v-if="bgTheme === 'color'" class="color-picker-wrapper">
              <input 
                type="color" 
                :value="customColor" 
                @input="updateColor($event.target.value)"
                class="color-picker"
              />
            </div>

          </div>
        </div>

        <!-- Блок: Режим устройства -->
        <!-- ... (оставляем без изменений) ... -->
        <div class="settings-group">
          <h3 class="settings-group-title">Режим устройства</h3>
          <div class="settings-options">
            <label class="settings-radio-label">
              <input type="radio" name="deviceMode" value="auto" :checked="deviceMode === 'auto'" @change="updateDeviceMode('auto')" />
              Авто (сейчас: {{ isMobile ? 'Мобильный' : 'Десктоп' }})
            </label>
            <label class="settings-radio-label">
              <input type="radio" name="deviceMode" value="desktop" :checked="deviceMode === 'desktop'" @change="updateDeviceMode('desktop')" />
              Десктоп
            </label>
            <label class="settings-radio-label">
              <input type="radio" name="deviceMode" value="mobile" :checked="deviceMode === 'mobile'" @change="updateDeviceMode('mobile')" />
              Мобильный
            </label>
          </div>
        </div>

      </div>
    </div>
  </div>
</template>

<script>
import { mapGetters, mapActions } from 'vuex';
import { BG_THEMES } from '@/store/modules/appearance';

export default {
  name: 'AppSettings',

  data() {
    // Встраиваются при сборке (vue.config.js: appVersion из package.json и коммит)
    return {
      appVersion: process.env.VUE_APP_VERSION || '—',
      appCommit: process.env.VUE_APP_COMMIT || '',
    };
  },

  computed: {
    serverVersion() {
      return this.$store.getters['service/serverVersion'];
    },
    versionMismatch() {
      return Boolean(this.serverVersion && process.env.VUE_APP_VERSION && this.serverVersion !== process.env.VUE_APP_VERSION);
    },
    ...mapGetters('appearance', ['bgTheme', 'customColor']), // <--- Добавили customColor
    ...mapGetters('config', ['deviceMode', 'isMobile']),

    themes() {
      return BG_THEMES;
    },
  },

  methods: {
    ...mapActions('appearance', ['setTheme', 'setCustomColor']), // <--- Добавили setCustomColor
    ...mapActions('config', ['setDeviceMode']),

    updateTheme(themeKey) {
      this.setTheme(themeKey);
    },

    updateColor(newColor) {
      this.setCustomColor(newColor); // <--- Вызываем action
    },

    updateDeviceMode(mode) {
      this.setDeviceMode(mode);
    },

    goBack() {
      this.$router.push('/');
    },
  },
};
</script>