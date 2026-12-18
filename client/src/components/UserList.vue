<!-- components/UserList.vue -->
<!-- Экран «Пользователи» (/users, уровень 3+): уровень доступа, блокировка, сброс пароля, удаление,
     новый пользователь. Данные и правки — store/modules/users.js.
     Уровень 3 (администратор объекта) — пользователи своего объекта (dID), уровни 1–3; запись
     администратора системы — только просмотр. Уровень 4 (администратор системы) — все объекты, уровни 1–4,
     новый пользователь — в любой объект. Те же ограничения проверяет сервер.
     Сброс пароля: пароль, заданный пользователем, удаляется — остаётся пароль по умолчанию (заданный
     администратором), при входе потребуется задать свой. Нет пароля по умолчанию — задаётся новый временный.
     Себя здесь не меняют: уровень, блокировка и удаление своей записи запрещены и на сервере. -->
<template>
  <div class="settings-page users-page">
    <div class="settings-container">
      <p v-if="!loaded" class="notification-hint" data-test="loading">Загрузка…</p>
      <p v-else-if="error" class="error login-error" role="alert" data-test="load-error">{{ error }}</p>

      <section
        v-for="u in users"
        :key="u.username"
        class="settings-group users-card"
        :class="{ 'users-card--disabled': u.disabled }"
        :data-test="`user-${u.username}`"
      >
        <h3 class="settings-group-title">
          {{ u.displayName || u.username }}<span v-if="isSelf(u)" class="users-self"> — это вы</span>
        </h3>
        <dl class="profile-list">
          <div class="profile-row">
            <dt>Логин</dt>
            <dd class="profile-mono">{{ u.username }}</dd>
          </div>
          <div v-if="isSuper" class="profile-row">
            <dt>Объект</dt>
            <dd data-test="object">{{ objectName(u.dID) }}</dd>
          </div>
          <div class="profile-row">
            <dt>Уровень доступа</dt>
            <dd>
              <span v-if="!canManage(u)">{{ levelLabel(u.permissionLevel) }}</span>
              <select
                v-else
                class="device-input users-level"
                :value="u.permissionLevel"
                :disabled="busy"
                :aria-label="`Уровень доступа ${u.username}`"
                data-test="level"
                @change="setLevel(u, $event.target.value)"
              >
                <option v-for="l in levels" :key="l" :value="l">{{ l }} — {{ levelLabel(l) }}</option>
              </select>
            </dd>
          </div>
          <div class="profile-row">
            <dt>Состояние</dt>
            <dd data-test="status">{{ statusText(u) }}</dd>
          </div>
          <div class="profile-row">
            <dt>Telegram</dt>
            <dd>{{ u.telegram?.linked ? (u.telegram.username ? `@${u.telegram.username}` : 'привязан') : 'не привязан' }}</dd>
          </div>
          <div class="profile-row">
            <dt>Последний вход</dt>
            <dd>{{ u.lastLoginAt ? formatDateTime(u.lastLoginAt) : 'не входил' }}</dd>
          </div>
        </dl>

        <p v-if="isSelf(u)" class="profile-muted users-note">Свой пароль — «Профиль» → «Сменить пароль».</p>
        <p v-else-if="!canManage(u)" class="profile-muted users-note" data-test="super-note">
          Администратора системы меняет только администратор системы.
        </p>

        <template v-else>
          <div class="scenario-buttons users-actions">
            <button type="button" class="scenario-button" :disabled="busy" data-test="reset" @click="startReset(u)">
              Сбросить пароль
            </button>
            <button type="button" class="scenario-button" :disabled="busy" data-test="toggle-disabled" @click="toggleDisabled(u)">
              {{ u.disabled ? 'Разблокировать' : 'Заблокировать' }}
            </button>
            <button type="button" class="scenario-button scenario-button--danger" :disabled="busy" data-test="delete" @click="remove(u)">
              Удалить
            </button>
          </div>

          <!-- Нет пароля по умолчанию (пользователь сменил пароль до этой версии) — задать новый временный -->
          <form v-if="resetFor === u.username" class="login-form users-reset" novalidate data-test="reset-form" @submit.prevent="resetWithNew(u)">
            <p class="login-note">
              У «{{ u.username }}» нет пароля по умолчанию. Задайте временный пароль — он станет паролем
              по умолчанию; при входе пользователь задаст свой.
            </p>
            <label class="login-field">
              <span>Временный пароль (не короче {{ minLength }} символов)</span>
              <input v-model="newPassword" type="text" autocomplete="off" data-test="new-password" />
            </label>
            <div class="scenario-buttons">
              <button type="submit" class="scenario-button scenario-button--primary" :disabled="busy || newPassword.length < minLength" data-test="reset-submit">
                Задать пароль
              </button>
              <button type="button" class="scenario-button" :disabled="busy" @click="cancelReset">Отмена</button>
            </div>
          </form>
        </template>

        <p v-if="notes[u.username]" class="users-result" :class="`users-result--${notes[u.username].type}`" role="status" data-test="note">
          {{ notes[u.username].text }}
        </p>
      </section>

      <!-- Новый пользователь -->
      <section v-if="loaded && !error" class="settings-group" data-test="create">
        <h3 class="settings-group-title">Новый пользователь</h3>
        <form class="login-form" novalidate @submit.prevent="create">
          <label class="login-field">
            <span>Логин (3–32 символа: буквы, цифры, _ . -)</span>
            <input v-model.trim="form.username" type="text" autocomplete="off" data-test="new-username" />
          </label>
          <label class="login-field">
            <span>Имя (необязательно)</span>
            <input v-model.trim="form.displayName" type="text" autocomplete="off" data-test="new-name" />
          </label>
          <label class="login-field">
            <span>Временный пароль (не короче {{ minLength }} символов) — он же пароль по умолчанию</span>
            <input v-model="form.password" type="text" autocomplete="off" data-test="new-user-password" />
          </label>
          <label v-if="isSuper" class="login-field">
            <span>Объект</span>
            <select v-model="form.dataSource" class="device-input" data-test="new-object">
              <option v-for="d in datasources" :key="d.did" :value="d.did">{{ d.name || d.did }} ({{ d.did }})</option>
            </select>
          </label>
          <label class="login-field">
            <span>Уровень доступа</span>
            <select v-model.number="form.level" class="device-input" data-test="new-level">
              <option v-for="l in levels" :key="l" :value="l">{{ l }} — {{ levelLabel(l) }}</option>
            </select>
          </label>
          <button type="submit" class="scenario-button scenario-button--primary login-submit" :disabled="busy || !canCreate" data-test="create-submit">
            Создать
          </button>
          <p v-if="createNote" class="users-result" :class="`users-result--${createNote.type}`" role="status" data-test="create-note">
            {{ createNote.text }}
          </p>
        </form>
      </section>
    </div>
  </div>
</template>

<script>
import logger from '@/store/modules/logger';
import { formatDateTime } from '@/utils/timeUtils';

const LEVELS = { 1: 'просмотр', 2: 'управление', 3: 'администратор объекта', 4: 'администратор системы' };
const SUPER_LEVEL = 4;
const USERNAME_RE = /^[\p{L}\p{N}_.-]{3,32}$/u; // как на сервере (userStore)

const ERRORS = {
  SELF_EDIT: 'Нельзя менять собственный уровень или блокировать себя',
  SELF_DELETE: 'Нельзя удалить собственную учётную запись',
  LAST_ADMIN: 'Нельзя оставить систему без администратора',
  LEVEL_TOO_HIGH: 'Уровень 4 назначает только администратор системы',
  USER_EXISTS: 'Такой логин уже есть',
  TIMEOUT: 'Сервер не ответил — попробуйте ещё раз',
  NO_CONNECTION: 'Нет соединения с сервером',
};

export default {
  name: 'UserList',
  data() {
    return {
      busy: false,
      notes: {},
      resetFor: null,
      newPassword: '',
      form: { username: '', displayName: '', password: '', level: 1, dataSource: '' },
      createNote: null,
    };
  },
  computed: {
    loaded() { return this.$store.getters['users/loaded']; },
    error() { return this.$store.getters['users/error']; },
    isSuper() { return (this.$store.getters.level || 0) >= SUPER_LEVEL; },
    levels() { return this.isSuper ? [1, 2, 3, 4] : [1, 2, 3]; },
    datasources() { return this.$store.getters['users/datasources'] || []; },
    // Администратору системы — по объектам (свой первым), внутри — по уровню и логину
    users() {
      const own = this.$store.getters.dID;
      const objectKey = (u) => (u.dID === own ? '' : String(u.dID));
      return [...this.$store.getters['users/list']].sort((a, b) =>
        objectKey(a).localeCompare(objectKey(b))
        || (b.permissionLevel - a.permissionLevel)
        || String(a.username).localeCompare(String(b.username)));
    },
    me() { return String(this.$store.state.auth?.user?.username || '').toLowerCase(); },
    minLength() { return this.$store.getters['service/passwordMinLength'] || 8; },
    canCreate() {
      return USERNAME_RE.test(this.form.username) && this.form.password.length >= this.minLength;
    },
  },
  watch: {
    // Объект нового пользователя по умолчанию — свой
    datasources: {
      immediate: true,
      handler() {
        if (!this.form.dataSource) this.form.dataSource = this.$store.getters.dID || '';
      },
    },
  },
  mounted() {
    this.$store.dispatch('users/request').catch((e) => logger.warn('[UserList] запрос списка:', e.message));
  },
  methods: {
    formatDateTime,
    levelLabel(l) { return LEVELS[l] || `уровень ${l}`; },
    isSelf(u) { return String(u.username).toLowerCase() === this.me; },
    // Себя не меняют; администратора системы меняет только администратор системы
    canManage(u) { return !this.isSelf(u) && (this.isSuper || u.permissionLevel < SUPER_LEVEL); },
    objectName(did) {
      const d = this.datasources.find((x) => x.did === did);
      return d?.name && d.name !== did ? `${d.name} (${did})` : did;
    },
    statusText(u) {
      const parts = [u.disabled ? 'заблокирован' : 'активен'];
      if (u.mustChangePassword) parts.push('временный пароль');
      return parts.join(', ');
    },
    note(username, type, text) {
      this.notes = { ...this.notes, [username]: { type, text } };
    },
    errorText(e) {
      if (e?.code === 'WEAK_PASSWORD' || e?.code === 'BAD_USERNAME' || e?.code === 'NO_DEFAULT_PASSWORD') return e.message;
      return ERRORS[e?.code] || e?.message || 'Действие не выполнено';
    },
    async run(username, action, payload, okText) {
      this.busy = true;
      try {
        await this.$store.dispatch(action, payload);
        this.note(username, 'ok', okText);
        return true;
      } catch (e) {
        logger.warn(`[UserList] ${action}:`, e?.code || '', e?.message);
        this.note(username, 'error', this.errorText(e));
        return false;
      } finally {
        this.busy = false;
      }
    },
    setLevel(u, value) {
      const level = Number(value);
      if (level === u.permissionLevel) return;
      this.run(u.username, 'users/updateUser', { username: u.username, patch: { permissionLevel: level } },
        `Уровень изменён: ${level} — ${this.levelLabel(level)}. Пользователю потребуется войти заново.`);
    },
    toggleDisabled(u) {
      const disabled = !u.disabled;
      if (disabled && !window.confirm(`Заблокировать «${u.username}»? Он сразу выйдет из приложения.`)) return;
      this.run(u.username, 'users/updateUser', { username: u.username, patch: { disabled } },
        disabled ? 'Заблокирован: войти не сможет' : 'Разблокирован');
    },
    startReset(u) {
      if (!u.hasDefaultPassword) {
        this.resetFor = u.username;
        this.newPassword = '';
        return;
      }
      if (!window.confirm(
        `Сбросить пароль «${u.username}»? Пароль, заданный пользователем, будет удалён — останется пароль ` +
        'по умолчанию. Пользователь выйдет на всех устройствах и при входе задаст новый пароль.',
      )) return;
      this.run(u.username, 'users/resetPassword', { username: u.username },
        'Пароль сброшен к паролю по умолчанию. При входе пользователь задаст свой.');
    },
    async resetWithNew(u) {
      const ok = await this.run(u.username, 'users/resetPassword', { username: u.username, newPassword: this.newPassword },
        'Временный пароль задан. При входе пользователь задаст свой.');
      if (ok) this.cancelReset();
    },
    cancelReset() {
      this.resetFor = null;
      this.newPassword = '';
    },
    remove(u) {
      if (!window.confirm(`Удалить пользователя «${u.username}»? Отменить это нельзя.`)) return;
      this.run(u.username, 'users/deleteUser', { username: u.username }, 'Удалён');
    },
    async create() {
      this.busy = true;
      this.createNote = null;
      const { username, displayName, password, level } = this.form;
      const dataSource = this.isSuper ? (this.form.dataSource || this.$store.getters.dID) : undefined;
      try {
        await this.$store.dispatch('users/createUser', { username, password, permissionLevel: level, displayName, dataSource });
        this.createNote = { type: 'ok', text: `Пользователь «${username}» создан. Сообщите ему логин и временный пароль.` };
        this.form = { username: '', displayName: '', password: '', level: 1, dataSource: this.form.dataSource };
      } catch (e) {
        logger.warn('[UserList] createUser:', e?.code || '', e?.message);
        this.createNote = { type: 'error', text: this.errorText(e) };
      } finally {
        this.busy = false;
      }
    },
  },
};
</script>
