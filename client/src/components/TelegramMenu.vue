<!-- components/TelegramMenu.vue -->
<!-- Экран «Telegram-бот» (/telegram, уровень 3+): что пользователи объекта видят в меню бота — /info, кнопки
     «Всё», «Комнаты», «Параметры», «Камеры». Выключенное скрыто в меню и в ответах бота; уведомления приходят
     всегда, настройка на них не влияет (server/docs/telegram.md, «Меню /info»).
     Параметр скрывается целиком (во всех комнатах) или по отдельности; комната — со всеми параметрами.
     Группы — по стандартному названию: своё название параметра на группу не влияет (utils/telegramMenu.js).
     Данные — store/modules/telegramMenu.js; правки копятся на экране и уходят кнопкой «Сохранить». -->
<template>
  <div class="settings-page telegram-menu-page">
    <div class="settings-container">
      <p class="notification-hint telegram-menu-intro">
        Что пользователи объекта видят в меню Telegram-бота: /info и кнопки «Всё», «Комнаты», «Параметры», «Камеры».
        Уведомления приходят всегда — эта настройка на них не влияет.
      </p>
      <p v-if="!loaded" class="notification-hint" data-test="loading">Загрузка…</p>

      <template v-else>
        <section v-if="model.groups.length" class="settings-group" data-test="groups">
          <h3 class="settings-group-title">Параметры</h3>
          <p class="notification-hint telegram-menu-note">Выключенный параметр скрыт во всех комнатах.</p>
          <div class="telegram-menu-list telegram-menu-list--grid">
            <label v-for="g in model.groups" :key="g.title" class="notification-switch telegram-menu-switch">
              <input
                type="checkbox"
                :checked="groupVisible(g)"
                :data-test="`group-${g.baseKeys[0]}`"
                @change="setGroup(g, $event.target.checked)"
              />
              <span class="notification-switch-track" aria-hidden="true"></span>
              <span>{{ g.title }}</span>
            </label>
          </div>
        </section>

        <section v-for="room in model.rooms" :key="room.key" class="settings-group" :data-test="`room-${room.key}`">
          <h3 class="settings-group-title">{{ room.title }}</h3>
          <label class="notification-switch telegram-menu-switch">
            <input type="checkbox" :checked="roomVisible(room)" :data-test="`room-toggle-${room.key}`" @change="toggle('rooms', room.key, $event.target.checked)" />
            <span class="notification-switch-track" aria-hidden="true"></span>
            <span>Показывать комнату</span>
          </label>
          <div class="telegram-menu-list telegram-menu-items" :class="{ 'telegram-menu-off': !roomVisible(room) }">
            <label v-for="it in room.items" :key="it.key" class="notification-switch telegram-menu-switch">
              <input
                type="checkbox"
                :checked="itemVisible(it)"
                :disabled="!roomVisible(room) || !groupVisibleByKey(it.baseKey)"
                :data-test="`item-${it.key}`"
                @change="toggle('items', it.key, $event.target.checked)"
              />
              <span class="notification-switch-track" aria-hidden="true"></span>
              <span>
                {{ it.title }}<span v-if="it.title !== it.std" class="telegram-menu-std"> · {{ it.std }}</span>
                <span v-if="!groupVisibleByKey(it.baseKey)" class="telegram-menu-std"> — скрыт параметр «{{ it.std }}»</span>
              </span>
            </label>
          </div>
        </section>

        <section v-if="cameras.length" class="settings-group" data-test="cameras">
          <h3 class="settings-group-title">Камеры</h3>
          <div class="telegram-menu-list">
            <label v-for="c in cameras" :key="c.id" class="notification-switch telegram-menu-switch">
              <input type="checkbox" :checked="!form.cameras.includes(c.id)" :data-test="`camera-${c.id}`" @change="toggle('cameras', c.id, $event.target.checked)" />
              <span class="notification-switch-track" aria-hidden="true"></span>
              <span>{{ c.title || c.id }}</span>
            </label>
          </div>
        </section>

        <p v-if="!model.rooms.length && !cameras.length" class="notification-hint" data-test="empty">
          Конфигурация объекта ещё не загружена или пуста.
        </p>

        <div class="scenario-buttons telegram-menu-actions">
          <button type="button" class="scenario-button" :disabled="!dirty || busy" data-test="save" @click="save">Сохранить</button>
          <button type="button" class="scenario-button" :disabled="!dirty || busy" data-test="revert" @click="revert">Отменить изменения</button>
          <button type="button" class="scenario-button" :disabled="busy || allVisible" data-test="show-all" @click="showAll">Показать всё</button>
        </div>
        <p v-if="updatedAt" class="notification-hint telegram-menu-note" data-test="updated">
          Изменено {{ formatDateTime(updatedAt) }}{{ updatedBy ? ` · ${updatedBy}` : '' }}
        </p>
        <p v-if="error" class="notification-error" role="alert" data-test="error">{{ error }}</p>
      </template>
    </div>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import { formatDateTime } from '@/utils/timeUtils';
import { buildMenuModel, normalizeHidden, emptyHidden } from '@/utils/telegramMenu';

export default {
  name: 'TelegramMenu',

  data() {
    return { form: emptyHidden(), busy: false, error: '' };
  },

  computed: {
    ...mapGetters('telegramMenu', ['hidden', 'loaded', 'updatedAt', 'updatedBy']),
    ...mapGetters('sortParams', ['getSensorTitle']),
    ...mapGetters('video', { videoCameras: 'cameras' }),
    ...mapGetters(['dID']),

    model() {
      const config = this.$store.getters['config/getConfig'](this.dID);
      return buildMenuModel(config, this.getSensorTitle);
    },
    cameras() {
      return this.videoCameras || [];
    },
    dirty() {
      return JSON.stringify(normalizeHidden(this.form)) !== JSON.stringify(normalizeHidden(this.hidden));
    },
    allVisible() {
      return Object.values(this.form).every((list) => !list.length);
    },
  },

  watch: {
    // Пришло с сервера (своё сохранение или правка в другом окне): без несохранённых правок — показать
    hidden: {
      handler(h) {
        if (!this.busy) this.form = normalizeHidden(h);
      },
      immediate: true,
      deep: true,
    },
  },

  mounted() {
    this.$store.dispatch('telegramMenu/request').catch(() => {});
    if (!this.cameras.length) this.$store.dispatch('video/requestCameras').catch(() => {});
  },

  methods: {
    formatDateTime,

    groupVisible(g) {
      return !g.baseKeys.every((k) => this.form.groups.includes(k));
    },
    groupVisibleByKey(baseKey) {
      return !this.form.groups.includes(baseKey);
    },
    roomVisible(room) {
      return !this.form.rooms.includes(room.key);
    },
    itemVisible(it) {
      return !this.form.items.includes(it.key);
    },

    // visible — переключатель включён (показывать), значит из списка скрытого убрать
    toggle(list, key, visible) {
      const set = new Set(this.form[list]);
      if (visible) set.delete(key);
      else set.add(key);
      this.form = { ...this.form, [list]: [...set] };
    },
    setGroup(g, visible) {
      const set = new Set(this.form.groups);
      for (const k of g.baseKeys) {
        if (visible) set.delete(k);
        else set.add(k);
      }
      this.form = { ...this.form, groups: [...set] };
    },

    revert() {
      this.form = normalizeHidden(this.hidden);
      this.error = '';
    },
    showAll() {
      this.form = emptyHidden();
    },

    async save() {
      this.busy = true;
      this.error = '';
      try {
        await this.$store.dispatch('telegramMenu/save', this.form);
        this.form = normalizeHidden(this.hidden);
        this.$store.dispatch('popup/show', { message: 'Меню Telegram-бота сохранено', type: 'success', duration: 2500 });
      } catch (e) {
        this.error = e.message || 'Не сохранено';
      } finally {
        this.busy = false;
      }
    },
  },
};
</script>
