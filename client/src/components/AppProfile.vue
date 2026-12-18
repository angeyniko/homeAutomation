<!-- components/AppProfile.vue -->
<!-- Профиль (/profile, уровень 1): текущая учётная запись, объект (dID), подключение к серверу (с уровня 2), Telegram, выход.
     Страница внутри основного каркаса (MainView): шапка общая, заголовок — meta.title маршрута, как у «Сообщений».
     Плашки — .settings-group, как в «Настройках».
     Подробные данные (имя, email, последний вход, Telegram) — запрос auth/profile; пока ответа нет
     или сервер недоступен, показываются данные сессии (логин, уровень, dID). -->
<template>
  <div class="settings-page">
    <div class="settings-container">

        <!-- Учётная запись -->
        <div class="settings-group" data-test="account">
          <h3 class="settings-group-title">Учётная запись</h3>
          <dl class="profile-list">
            <div class="profile-row">
              <dt>Логин</dt>
              <dd data-test="username">{{ username }}</dd>
            </div>
            <div v-if="profile?.displayName" class="profile-row">
              <dt>Имя</dt>
              <dd data-test="display-name">{{ profile.displayName }}</dd>
            </div>
            <div v-if="profile?.email" class="profile-row">
              <dt>Email</dt>
              <dd data-test="email">{{ profile.email }}</dd>
            </div>
            <div class="profile-row">
              <dt>Уровень доступа</dt>
              <dd data-test="level">{{ levelLabel }}</dd>
            </div>
            <div v-if="profile?.lastLoginAt" class="profile-row">
              <dt>Последний вход по паролю</dt>
              <dd data-test="last-login">{{ fmt(profile.lastLoginAt) }}</dd>
            </div>
            <div v-if="profile?.createdAt" class="profile-row">
              <dt>Создана</dt>
              <dd>{{ fmt(profile.createdAt) }}</dd>
            </div>
          </dl>
          <p v-if="mustChangePassword" class="notification-hint warning" data-test="must-change">
            Пароль временный — смените его.
          </p>
          <div class="scenario-buttons profile-actions">
            <button type="button" class="scenario-button" data-test="change-password" @click="changePassword">Сменить пароль</button>
            <button
              type="button"
              class="scenario-button"
              data-test="reset-password"
              :disabled="resetBusy || noDefaultPassword"
              @click="confirmReset"
            >Сбросить пароль</button>
          </div>
          <p v-if="noDefaultPassword" class="profile-muted" data-test="no-default">
            Сброс недоступен: пароля по умолчанию нет — попросите администратора задать временный пароль.
          </p>
          <p v-else class="profile-muted" data-test="reset-hint">
            Сброс удаляет ваш пароль — останется пароль по умолчанию, выданный администратором.
          </p>
          <p v-if="resetError" class="notification-hint warning" role="alert" data-test="reset-error">{{ resetError }}</p>
          <p v-if="profileError" class="notification-hint" data-test="profile-error">
            Подробные данные не получены ({{ profileError }}) — показаны данные сессии.
          </p>
        </div>

        <!-- Объект -->
        <div class="settings-group" data-test="object">
          <h3 class="settings-group-title">Объект</h3>
          <dl class="profile-list">
            <div class="profile-row">
              <dt>dID</dt>
              <dd class="profile-mono" data-test="did">{{ dID || '—' }}</dd>
            </div>
            <div v-if="profile?.dataSourceName" class="profile-row">
              <dt>Название</dt>
              <dd data-test="did-name">{{ profile.dataSourceName }}</dd>
            </div>
          </dl>
        </div>

        <!-- Подключение — с уровня 2 (уровню 1 техническая информация не нужна) -->
        <div v-if="showConnection" class="settings-group" data-test="connection">
          <h3 class="settings-group-title">Подключение</h3>
          <dl class="profile-list">
            <div class="profile-row">
              <dt>Состояние</dt>
              <dd data-test="conn-status">
                <span class="profile-status" :class="connected ? 'profile-status--on' : 'profile-status--off'"></span>
                {{ connected ? 'подключено' : 'нет связи с сервером' }}
              </dd>
            </div>
            <div v-if="connected && connectedAt" class="profile-row">
              <dt>Подключено</dt>
              <dd data-test="connected-at">{{ fmt(connectedAt) }} <span class="profile-muted">({{ connectedFor }})</span></dd>
            </div>
            <div class="profile-row">
              <dt>Сервер</dt>
              <dd class="profile-mono" data-test="server">{{ serverUrl }}</dd>
            </div>
            <div v-if="expiresAt" class="profile-row">
              <dt>Сессия действует до</dt>
              <dd data-test="expires">{{ fmt(expiresAt) }} <span class="profile-muted">продлевается автоматически</span></dd>
            </div>
          </dl>
        </div>

        <!-- Telegram -->
        <div v-if="profile" class="settings-group" data-test="telegram">
          <h3 class="settings-group-title">Telegram</h3>
          <dl class="profile-list">
            <div class="profile-row">
              <dt>Бот</dt>
              <dd data-test="telegram-state">
                <template v-if="profile.telegram?.linked">
                  привязан{{ profile.telegram.username ? ` (@${profile.telegram.username})` : '' }}
                  <span v-if="profile.telegram.linkedAt" class="profile-muted">с {{ fmt(profile.telegram.linkedAt) }}</span>
                </template>
                <template v-else>не привязан</template>
              </dd>
            </div>
          </dl>
        </div>

        <div class="scenario-buttons">
          <button type="button" class="scenario-button scenario-button--danger" data-test="logout"
            :disabled="isLoading" @click="confirmLogout">
            {{ isLoading ? 'Выход…' : 'Выйти' }}
          </button>
        </div>
        <p v-if="errorMessage" class="notification-hint warning">{{ errorMessage }}</p>

      </div>
  </div>
</template>

<script>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { useStore } from 'vuex';
import { useRouter } from 'vue-router';
import logger from '@/store/modules/logger';
import { formatDateTime, formatDuration } from '@/utils/timeUtils';

const LEVELS = { 1: 'просмотр', 2: 'управление', 3: 'администратор объекта', 4: 'администратор системы' };

export default {
  name: 'AppProfile',

  setup() {
    const store = useStore();
    const router = useRouter();

    const isLoading = ref(false);
    const errorMessage = ref('');
    const profile = ref(null);
    const profileError = ref('');
    const now = ref(Date.now());
    let ticker = null;

    const session = computed(() => store.state.auth);
    const username = computed(() => profile.value?.username || session.value.user?.username || '—');
    const level = computed(() => profile.value?.permissionLevel ?? session.value.level);
    const levelLabel = computed(() => (level.value ? `${level.value} — ${LEVELS[level.value] || 'особый'}` : '—'));
    const dID = computed(() => profile.value?.dID || session.value.dID);
    const mustChangePassword = computed(() => store.getters['auth/mustChangePassword']);
    const showConnection = computed(() => Number(session.value.level) >= 2);
    const expiresAt = computed(() => store.getters['auth/tokenExpiresAt']);
    const connected = computed(() => store.getters['websocket/isConnected']);
    const connectedAt = computed(() => store.getters['websocket/connectedAt']);
    const serverUrl = computed(() => store.getters['websocket/serverUrl']);
    const connectedFor = computed(() => formatDuration(now.value - (connectedAt.value || now.value)));

    async function loadProfile() {
      try {
        profile.value = await store.dispatch('auth/fetchProfile');
        profileError.value = '';
      } catch (e) {
        profileError.value = e.code === 'NO_CONNECTION' || e.code === 'TIMEOUT' ? 'нет связи с сервером' : (e.message || 'ошибка');
        logger.warn('[AppProfile] - loadProfile -', e.code || e.message);
      }
    }

    onMounted(() => {
      loadProfile();
      ticker = setInterval(() => { now.value = Date.now(); }, 1000);
    });
    onBeforeUnmount(() => clearInterval(ticker));
    // Связь восстановилась — данные могли устареть (например, привязали Telegram)
    watch(connected, (v, old) => { if (v && !old) loadProfile(); });

    // Сброс своего пароля: остаётся пароль по умолчанию (выдан администратором); выход на всех устройствах
    const resetBusy = ref(false);
    const resetError = ref('');
    const noDefaultPassword = computed(() => profile.value?.hasDefaultPassword === false);
    const confirmReset = async () => {
      if (!window.confirm(
        'Сбросить пароль? Ваш пароль будет удалён — останется пароль по умолчанию, выданный администратором. ' +
        'Вы выйдете на всех устройствах; войдите с паролем по умолчанию и задайте новый.',
      )) return;
      resetBusy.value = true;
      resetError.value = '';
      try {
        await store.dispatch('auth/resetOwnPassword');
        store.dispatch('popup/show', {
          message: 'Пароль сброшен. Войдите с паролем по умолчанию и задайте новый.',
          type: 'success',
          duration: 6000,
        });
        router.push('/login');
      } catch (e) {
        logger.warn('[AppProfile] - resetOwnPassword -', e.code || e.message);
        resetError.value = e.code === 'NO_CONNECTION' || e.code === 'TIMEOUT'
          ? 'Нет связи с сервером — попробуйте позже'
          : (e.message || 'Пароль не сброшен');
      } finally {
        resetBusy.value = false;
      }
    };

    const confirmLogout = () => {
      if (window.confirm('Вы уверены, что хотите выйти?')) {
        handleLogout();
      }
    };

    const handleLogout = async () => {
      try {
        isLoading.value = true;
        errorMessage.value = '';
        await store.dispatch('auth/logout');
        router.push('/login');
      } catch (error) {
        errorMessage.value = 'Ошибка выхода из системы';
        console.error('Ошибка:', error);
      } finally {
        isLoading.value = false;
      }
    };

    return {
      profile, profileError, username, levelLabel, dID, mustChangePassword, expiresAt,
      connected, connectedAt, connectedFor, serverUrl,
      isLoading, errorMessage, confirmLogout, handleLogout,
      fmt: formatDateTime,
      changePassword: () => router.push('/change-password'),
      resetBusy, resetError, noDefaultPassword, confirmReset, showConnection,
    };
  },
};
</script>
