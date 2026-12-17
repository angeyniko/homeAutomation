<!-- components/DeviceScan.vue -->
<!-- Поиск новых устройств (/devices/scan, уровень 3). Node-RED на время поиска слушает все топики MQTT
     (или NR_SCAN_TOPICS) и присылает: список устройств zigbee2mqtt и топики, которых нет в devices.json.
     Для каждого — черновик описания (utils/deviceSuggest.js); «Добавить» открывает его в редакторе.
     devices.json поиск не меняет. -->
<template>
  <div class="scenario-page device-page">
    <div class="scenario-toolbar">
      <button type="button" class="notification-chip" data-test="back" @click="$router.push('/devices')">← Устройства</button>
      <h3>Поиск устройств</h3>
    </div>

    <section class="settings-group scenario-section">
      <p class="notification-hint">
        Node-RED на время поиска слушает все сообщения MQTT и показывает устройства, которых ещё нет в описании:
        Zigbee-устройства из zigbee2mqtt и другие топики (Tasmota, Shelly, ESP). Чтобы устройство попало в поиск,
        оно должно прислать что-нибудь за это время: нажмите кнопку, подышите на датчик, переключите реле.
      </p>
      <div class="notification-chips">
        <button v-for="d in durations" :key="d" type="button" class="notification-chip small-chip"
                :class="{ active: duration === d }" :disabled="running" @click="duration = d">{{ d < 60 ? `${d} с` : `${d / 60} мин` }}</button>
      </div>
      <div class="scenario-buttons">
        <button v-if="!running" type="button" class="scenario-button scenario-button--primary" data-test="start" :disabled="!manifest" @click="start">
          {{ scan ? 'Искать снова' : 'Начать поиск' }}
        </button>
        <button v-else type="button" class="scenario-button" data-test="stop" @click="stop">Остановить</button>
      </div>
      <p class="notification-hint" data-test="status">{{ statusText }}</p>
      <p v-if="scanError" class="notification-error" role="alert" data-test="scan-error">{{ scanErrorText }}</p>
      <label class="device-field">
        <span>Комната для новых устройств</span>
        <select v-model="room" class="device-input" data-test="room">
          <option value="">— выбрать в редакторе —</option>
          <option v-for="r in roomOptions" :key="r.key" :value="r.key">{{ r.label }}</option>
        </select>
      </label>
    </section>

    <template v-if="scan">
      <h4 class="device-subtitle">Zigbee (zigbee2mqtt)</h4>
      <p v-if="!scan.zigbee" class="notification-hint" data-test="no-zigbee">
        Список zigbee2mqtt не получен: zigbee2mqtt не установлен, не подключён к брокеру или у него другой base_topic.
      </p>
      <p v-else-if="!found.zigbee.length" class="notification-hint" data-test="zigbee-none">
        Новых Zigbee-устройств нет{{ found.configuredZigbee.length ? `, в описании уже ${found.configuredZigbee.length}` : '' }}.
        Новое устройство подключается в zigbee2mqtt (Permit join), затем запустите поиск снова.
      </p>
      <p v-else-if="found.configuredZigbee.length" class="notification-hint">Уже в описании: {{ found.configuredZigbee.join(', ') }}</p>
      <div v-for="s in found.zigbee" :key="s.key" class="settings-group scenario-card device-found" :data-test="`found-${s.key}`">
        <div class="scenario-card-head">
          <span class="scenario-card-title">{{ s.name }}</span>
        </div>
        <p class="notification-hint device-topic">{{ s.subtitle }}</p>
        <p class="notification-hint device-topic">{{ s.topic }}</p>
        <div class="device-points">
          <span v-for="p in s.device.points" :key="`${p.request}|${p.item_name}|${p.path}`" class="device-point">
            {{ p.item_name || '?' }}<span v-if="p.set" aria-label="управляется"> ✎</span>
          </span>
        </div>
        <p v-if="s.skipped.length" class="notification-hint">Не добавлено: {{ s.skipped.join(', ') }}</p>
        <p v-for="(w, i) in s.warnings" :key="i" class="notification-hint warning">{{ w }}</p>
        <div><button type="button" class="notification-chip small-chip active" :data-test="`add-${s.key}`" @click="add(s)">Добавить</button></div>
      </div>

      <h4 class="device-subtitle">Другие топики MQTT</h4>
      <p v-if="!found.topics.length" class="notification-hint" data-test="topics-none">Незнакомых топиков не было.</p>
      <div v-for="s in found.topics" :key="s.key" class="settings-group scenario-card device-found" :data-test="`found-${s.key}`">
        <div class="scenario-card-head">
          <span class="scenario-card-title device-topic">{{ s.topic }}</span>
        </div>
        <p class="notification-hint">{{ s.subtitle }}</p>
        <ul class="device-sample">
          <li v-for="f in s.sample.slice(0, 8)" :key="f.path">{{ f.path ? `${f.path}: ` : '' }}{{ f.value }}</li>
          <li v-if="s.sample.length > 8">… ещё {{ s.sample.length - 8 }}</li>
        </ul>
        <div class="device-points">
          <span v-for="(p, i) in s.device.points" :key="i" class="device-point">{{ p.item_name || '?' }}<span v-if="p.set"> ✎</span></span>
        </div>
        <p v-for="(w, i) in s.warnings" :key="i" class="notification-hint warning">{{ w }}</p>
        <div><button type="button" class="notification-chip small-chip active" :data-test="`add-${s.key}`" @click="add(s)">Добавить</button></div>
      </div>
      <p v-if="scan.dropped" class="notification-hint">Топиков больше, чем показано: ещё {{ scan.dropped }}.</p>
    </template>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import { suggestions } from '@/utils/deviceSuggest';

const ERRORS = {
  NODERED_OFFLINE: 'Node-RED объекта не подключён к серверу — поиск невозможен.',
};

export default {
  name: 'DeviceScan',
  data() {
    return { duration: 60, durations: [30, 60, 120, 300], room: '', now: Date.now(), timer: null };
  },
  computed: {
    ...mapGetters('devices', ['manifest', 'rooms', 'pointOwners', 'rawDevices', 'scan', 'scanError']),
    running() {
      return this.scan?.state === 'running' && Date.parse(this.scan.until) > this.now;
    },
    remaining() {
      return this.running ? Math.max(0, Math.ceil((Date.parse(this.scan.until) - this.now) / 1000)) : 0;
    },
    statusText() {
      const s = this.scan;
      if (!s) return 'Поиск ещё не запускался.';
      const count = `сообщений ${s.messages || 0}, топиков ${(s.topics || []).length}, Zigbee ${s.zigbee ? s.zigbee.devices.length : '—'}`;
      if (this.running) return `Идёт поиск: осталось ${this.remaining} с · ${count}`;
      const at = s.receivedAt ? new Date(s.receivedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : '';
      return `${s.state === 'stopped' ? 'Остановлен' : 'Завершён'} ${at} · ${count}`;
    },
    scanErrorText() {
      return ERRORS[this.scanError?.code] || this.scanError?.message;
    },
    roomOptions() {
      return Object.entries(this.rooms || {}).map(([key, r]) => ({ key, label: `${r?.title || key} (${key})` }));
    },
    found() {
      return suggestions(this.scan, {
        manifest: this.manifest,
        pointOwners: this.pointOwners,
        room: this.room,
        existingIds: this.rawDevices.map((d) => d?.id),
      });
    },
  },
  mounted() {
    this.$store.dispatch('devices/requestScan')?.catch?.(() => {});
    if (!this.manifest) this.$store.dispatch('devices/request')?.catch?.(() => {});
    this.timer = setInterval(() => { this.now = Date.now(); }, 1000);
  },
  beforeUnmount() {
    clearInterval(this.timer);
  },
  methods: {
    start() {
      this.$store.dispatch('devices/startScan', { durationSec: this.duration })?.catch?.(() => {});
    },
    stop() {
      this.$store.dispatch('devices/stopScan')?.catch?.(() => {});
    },
    add(s) {
      this.$store.commit('devices/SET_DRAFT', s.device);
      this.$router.push('/devices/new');
    },
  },
};
</script>
