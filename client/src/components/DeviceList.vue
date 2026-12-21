<!-- components/DeviceList.vue -->
<!-- Экран «Устройства» (/devices, уровень 3): устройства из devices.json Node-RED, замечания разбора,
     комнаты (название и группа), параметры сервера без устройства. Правки уходят в Node-RED через
     сервер (store/modules/devices.js); новое описание приходит само, когда Node-RED перечитает файл. -->
<template>
  <div class="scenario-page device-page">
    <div class="scenario-toolbar">
      <h3>Устройства</h3>
      <div class="notification-chips">
        <button type="button" class="notification-chip" data-test="scan" :disabled="!manifest" @click="$router.push('/devices/scan')">
          Поиск
        </button>
        <button type="button" class="notification-chip" data-test="new" :disabled="!manifest" @click="$router.push('/devices/new')">
          + Новое
        </button>
      </div>
    </div>

    <p v-if="!loaded" class="notification-hint">Загрузка…</p>
    <p v-else-if="!manifest" class="notification-hint" data-test="no-manifest">
      Node-RED объекта ещё не прислал описание устройств. Проверьте, что Node-RED запущен и подключён
      к серверу, и что в нём установлены потоки с редактором устройств.
    </p>

    <template v-else>
      <div v-if="manifest.source === 'lastGood'" class="settings-group device-alert" role="alert" data-test="last-good">
        <strong>devices.json в Node-RED не прочитан — работает рабочая копия.</strong>
        <p class="notification-hint">{{ manifest.warnings[0] }}</p>
        <p class="notification-hint">Сохранение любой правки отсюда запишет исправный файл.</p>
      </div>

      <details v-if="otherWarnings.length" class="settings-group device-warnings" data-test="warnings">
        <summary>Замечания разбора: {{ otherWarnings.length }}</summary>
        <ul>
          <li v-for="(w, i) in otherWarnings" :key="i">{{ w }}</li>
        </ul>
      </details>

      <p v-if="!devices.length" class="notification-hint" data-test="empty">Устройств пока нет. Нажмите «+ Новое».</p>

      <div
        v-for="d in devices"
        :key="d.id"
        class="settings-group scenario-card"
        role="button"
        tabindex="0"
        :data-test="`device-${d.id}`"
        @click="open(d.id)"
        @keydown.enter="open(d.id)"
      >
        <div class="scenario-card-head">
          <span class="scenario-card-title">{{ d.title }}</span>
          <button
            v-if="d.ir"
            type="button"
            class="notification-chip small-chip"
            :data-test="`ir-${d.id}`"
            @click.stop="$router.push(`/devices/${encodeURIComponent(d.id)}/ir`)"
          >ИК-коды</button>
          <span class="notification-hint">{{ roomTitle(d.room) }}</span>
        </div>
        <p class="notification-hint device-topic">{{ d.id }} · {{ d.topic }}</p>
        <div class="device-points">
          <span v-for="p in d.points" :key="`${p.request}|${p.room}|${p.item_name}`" class="device-point" :title="pointHint(p)">
            {{ p.item_name }}<span v-if="p.writable" aria-label="управляется"> ✎</span>
          </span>
        </div>
      </div>

      <!-- Комнаты -->
      <section class="settings-group device-rooms" data-test="rooms">
        <h3 class="settings-group-title">Комнаты</h3>
        <p class="notification-hint">Название и группа видны на «Панели управления». Ключ (room01…) менять нельзя: по нему сервер хранит данные.</p>
        <div v-for="r in roomRows" :key="r.key" class="device-room-row">
          <span class="device-room-key">{{ r.key }}</span>
          <input v-model.trim="r.title" class="device-input" placeholder="Название" :aria-label="`Название ${r.key}`" />
          <input v-model.trim="r.group" class="device-input" placeholder="Группа" :aria-label="`Группа ${r.key}`" />
          <button
            type="button"
            class="notification-remove"
            :disabled="usedRooms.has(r.key)"
            :title="usedRooms.has(r.key) ? 'В комнате есть точки устройств' : 'Удалить комнату'"
            @click="removeRoom(r.key)"
          >×</button>
        </div>
        <div class="device-room-actions">
          <button type="button" class="notification-chip small-chip" data-test="add-room" @click="addRoom">+ Комната</button>
          <button type="button" class="notification-chip small-chip active" data-test="save-rooms" :disabled="!roomsChanged || busy" @click="saveRooms">
            Сохранить комнаты
          </button>
        </div>
        <ul v-if="roomErrors.length" class="device-errors" role="alert">
          <li v-for="(w, i) in roomErrors" :key="i">{{ w }}</li>
        </ul>
      </section>

      <details v-if="notInManifest.length" class="settings-group" data-test="not-in-manifest">
        <summary>Параметры сервера без устройства: {{ notInManifest.length }}</summary>
        <p class="notification-hint">
          Есть в данных сервера, но нет в devices.json: устройство удалено или переименовано,
          либо данные приходят из другого источника (например, Modbus).
        </p>
        <ul>
          <li v-for="p in notInManifest" :key="`${p.request}|${p.room}|${p.item_name}`">
            {{ roomTitle(p.room) }} · {{ p.item_name }} ({{ p.request }})
          </li>
        </ul>
      </details>
    </template>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';

const REQUEST_LABELS = { sensors: 'датчик', setpoints: 'уставка', system: 'состояние' };

export default {
  name: 'DeviceList',
  data() {
    return { roomRows: [], busy: false, roomErrors: [] };
  },
  computed: {
    ...mapGetters('devices', ['loaded', 'manifest', 'notInManifest', 'rooms']),
    devices() {
      return this.manifest?.devices || [];
    },
    otherWarnings() {
      const w = this.manifest?.warnings || [];
      return this.manifest?.source === 'lastGood' ? w.slice(1) : w;
    },
    usedRooms() {
      return new Set(this.devices.flatMap((d) => (d.points || []).map((p) => p.room)));
    },
    roomsChanged() {
      return JSON.stringify(this.roomsFromRows()) !== JSON.stringify(this.normRooms(this.rooms));
    },
  },
  watch: {
    rooms: { immediate: true, handler() { this.resetRooms(); } },
  },
  mounted() {
    this.$store.dispatch('devices/request')?.catch?.(() => {});
  },
  methods: {
    open(id) {
      this.$router.push(`/devices/${encodeURIComponent(id)}`);
    },
    roomTitle(key) {
      return this.rooms?.[key]?.title || key || 'без комнаты';
    },
    pointHint(p) {
      const range = p.min !== null && p.min !== undefined ? `, ${p.min}…${p.max}` : '';
      return `${REQUEST_LABELS[p.request] || p.request}, ${this.roomTitle(p.room)}, ${p.type}${range}`;
    },
    normRooms(rooms) {
      const out = {};
      for (const [k, r] of Object.entries(rooms || {})) out[k] = { title: r?.title || '', group: r?.group || '' };
      return out;
    },
    resetRooms() {
      this.roomRows = Object.entries(this.normRooms(this.rooms)).map(([key, r]) => ({ key, ...r }));
    },
    roomsFromRows() {
      const out = {};
      for (const r of this.roomRows) out[r.key] = { title: r.title, group: r.group };
      return out;
    },
    addRoom() {
      const used = new Set(this.roomRows.map((r) => r.key));
      let n = 1;
      while (used.has(`room${String(n).padStart(2, '0')}`)) n++;
      this.roomRows.push({ key: `room${String(n).padStart(2, '0')}`, title: '', group: '' });
    },
    removeRoom(key) {
      this.roomRows = this.roomRows.filter((r) => r.key !== key);
    },
    async saveRooms() {
      this.roomErrors = [];
      if (this.roomRows.some((r) => !r.title)) {
        this.roomErrors = ['У каждой комнаты должно быть название'];
        return;
      }
      // Комнаты сохраняются с полями, которых нет в форме (пояснения и т. п.)
      const rooms = {};
      for (const r of this.roomRows) rooms[r.key] = { ...(this.rooms[r.key] || {}), title: r.title, group: r.group };
      this.busy = true;
      try {
        await this.$store.dispatch('devices/save', { action: 'rooms', rooms });
        this.$store.dispatch('popup/show', { message: 'Комнаты сохранены', type: 'info', duration: 2500 });
      } catch (e) {
        this.roomErrors = e.warnings?.length ? e.warnings : [e.message];
      } finally {
        this.busy = false;
      }
    },
  },
};
</script>
