<!-- components/DeviceEditor.vue -->
<!-- Редактор одного устройства devices.json (/devices/new, /devices/:id; уровень 3).
     Форма или JSON. Поля, которых нет в форме, сохраняются как были (utils/deviceModel.js).
     Сохранение — devices/save: Node-RED делает резервную копию, проверяет и перечитывает файл. -->
<template>
  <div class="scenario-page device-editor">
    <div class="scenario-toolbar">
      <button type="button" class="notification-chip" data-test="back" @click="goBack">← Устройства</button>
      <div class="notification-chips">
        <button type="button" class="notification-chip" :class="{ active: !jsonMode }" data-test="mode-form" @click="setJsonMode(false)">Форма</button>
        <button type="button" class="notification-chip" :class="{ active: jsonMode }" data-test="mode-json" @click="setJsonMode(true)">JSON</button>
      </div>
    </div>
    <p v-if="leaveWarning" class="notification-hint warning" data-test="leave-warning">Изменения не сохранены. Нажмите «← Устройства» ещё раз, чтобы выйти без сохранения.</p>

    <p v-if="!loaded" class="notification-hint">Загрузка…</p>
    <p v-else-if="!manifest" class="notification-error">Node-RED ещё не прислал описание устройств.</p>
    <p v-else-if="notFound" class="notification-error" data-test="not-found">Устройство {{ deviceId }} не найдено — возможно, его удалили или переименовали.</p>

    <template v-else-if="form">
      <p v-if="fromScan" class="notification-hint warning" data-test="from-scan">
        Черновик из поиска устройств: проверьте названия, комнату и имена параметров, затем сохраните.
      </p>
      <!-- JSON -->
      <section v-if="jsonMode" class="settings-group scenario-section">
        <p class="notification-hint">Описание устройства, как в devices.json. Ошибки покажет проверка при сохранении.</p>
        <textarea v-model="jsonText" class="device-json" spellcheck="false" rows="22" aria-label="JSON устройства" data-test="json"></textarea>
      </section>

      <template v-else>
        <section class="settings-group scenario-section">
          <h3 class="settings-group-title">Устройство</h3>
          <label class="device-field">
            <span>id</span>
            <input v-model.trim="form.id" class="device-input" maxlength="64" placeholder="kitchen_sensor" data-test="id" />
          </label>
          <p v-if="!isNew && form.id !== deviceId" class="notification-hint warning">
            Новый id: параметры устройства на сервере останутся прежними (они привязаны к комнате и item_name).
          </p>
          <label class="device-field">
            <span>Название</span>
            <input v-model="form.title" class="device-input" maxlength="100" placeholder="Датчик на кухне" data-test="title" />
          </label>
          <label class="device-field">
            <span>MQTT-топик</span>
            <input v-model.trim="form.topic" class="device-input" placeholder="zigbee2mqtt/kitchen_sensor" data-test="topic" />
          </label>
          <label class="device-field">
            <span>Комната</span>
            <select v-model="form.room" class="device-input" data-test="room">
              <option value="">— у каждой точки своя —</option>
              <option v-for="r in roomOptions" :key="r.key" :value="r.key">{{ r.label }}</option>
            </select>
          </label>
        </section>

        <section class="settings-group scenario-section">
          <h3 class="settings-group-title scenario-collapse" data-test="advanced" @click="showAdvanced = !showAdvanced">
            Связь и опрос {{ showAdvanced ? '▾' : '▸' }}
          </h3>
          <template v-if="showAdvanced">
            <label class="device-field">
              <span>Нет связи через, с</span>
              <input v-model="form.timeoutSec" class="device-input" inputmode="decimal" :placeholder="defaultsHint('timeoutSec', 'не следить')" />
            </label>
            <div class="device-field">
              <span>Оповещать о потере связи</span>
              <div class="notification-chips">
                <button v-for="o in notifyOptions" :key="o.value" type="button" class="notification-chip small-chip"
                        :class="{ active: form.notifyOffline === o.value }" @click="form.notifyOffline = o.value">{{ o.label }}</button>
              </div>
            </div>
            <label class="device-field">
              <span>Параметр «на связи»</span>
              <input v-model.trim="form.connectItem" class="device-input" placeholder="connect_kitchen (необязательно)" />
            </label>
            <label class="notification-switch">
              <input v-model="form.pollOn" type="checkbox" data-test="poll" />
              <span class="notification-switch-track" aria-hidden="true"></span>
              <span>Опрашивать устройство</span>
            </label>
            <template v-if="form.pollOn">
              <label class="device-field"><span>Топик опроса</span>
                <input v-model.trim="form.pollTopic" class="device-input" :placeholder="`${form.topic || 'топик'}/get`" /></label>
              <label class="device-field"><span>Сообщение</span>
                <input v-model="form.pollPayload" class="device-input" placeholder='{"state": ""}' /></label>
              <label class="device-field"><span>Интервал, с</span>
                <input v-model="form.pollIntervalSec" class="device-input" inputmode="numeric" placeholder="60" /></label>
            </template>
          </template>
        </section>

        <section
          v-for="(p, i) in form.points"
          :key="i"
          class="settings-group scenario-section device-point-card"
          :data-test="`point-${i}`"
        >
          <div class="scenario-card-head">
            <h3 class="settings-group-title">Точка {{ p.item_name || i + 1 }}</h3>
            <button type="button" class="notification-remove" :title="'Удалить точку'" :data-test="`remove-point-${i}`" @click="form.points.splice(i, 1)">×</button>
          </div>
          <label class="device-field"><span>item_name</span>
            <input v-model.trim="p.item_name" class="device-input" maxlength="64" placeholder="temperature01" :data-test="`item-${i}`" /></label>
          <div class="device-field">
            <span>Вид</span>
            <div class="notification-chips">
              <button v-for="r in requests" :key="r.value" type="button" class="notification-chip small-chip"
                      :class="{ active: p.request === r.value }" @click="p.request = r.value">{{ r.label }}</button>
            </div>
          </div>
          <div class="device-field">
            <span>Тип</span>
            <div class="notification-chips">
              <button v-for="t in types" :key="t.value" type="button" class="notification-chip small-chip"
                      :class="{ active: p.type === t.value }" @click="p.type = t.value">{{ t.label }}</button>
            </div>
          </div>
          <label class="device-field"><span>Поле в сообщении</span>
            <input v-model.trim="p.path" class="device-input" placeholder="temperature (пусто — всё сообщение)" :data-test="`path-${i}`" /></label>
          <label class="device-field"><span>Комната</span>
            <select v-model="p.room" class="device-input">
              <option value="">как у устройства</option>
              <option v-for="r in roomOptions" :key="r.key" :value="r.key">{{ r.label }}</option>
            </select>
          </label>

          <h4 class="device-subtitle scenario-collapse" @click="toggle(i)">Обработка {{ openPoints[i] ? '▾' : '▸' }}</h4>
          <template v-if="openPoints[i]">
            <label class="device-field"><span>Свой топик</span>
              <input v-model.trim="p.topic" class="device-input" placeholder="как у устройства" /></label>
            <div class="device-grid">
              <label v-for="n in numFields" :key="n.key" class="device-field">
                <span>{{ n.label }}</span>
                <input v-model="p[n.key]" class="device-input" inputmode="decimal" :placeholder="n.placeholder" />
              </label>
            </div>
            <label class="device-field"><span>Замена значений (map)</span>
              <input v-model="p.map" class="device-input" placeholder='{"ON": true, "OFF": false}' /></label>
          </template>

          <label class="notification-switch">
            <input v-model="p.setOn" type="checkbox" :data-test="`set-${i}`" />
            <span class="notification-switch-track" aria-hidden="true"></span>
            <span>Управление из приложения</span>
          </label>
          <template v-if="p.setOn">
            <label class="device-field"><span>Топик записи</span>
              <input v-model.trim="p.setTopic" class="device-input" :placeholder="`${p.topic || form.topic || 'топик'}/set`" /></label>
            <label class="device-field"><span>Поле</span>
              <input v-model.trim="p.setField" class="device-input" placeholder="state (пусто — само значение)" /></label>
            <label class="device-field"><span>Замена (map)</span>
              <input v-model="p.setMap" class="device-input" placeholder='{"true": "ON", "false": "OFF"}' /></label>
            <label class="notification-switch">
              <input v-model="p.setEcho" type="checkbox" />
              <span class="notification-switch-track" aria-hidden="true"></span>
              <span>Устройство не отвечает состоянием — считать записанное</span>
            </label>
          </template>
        </section>

        <button type="button" class="notification-add" data-test="add-point" @click="addPoint">+ Точка</button>
      </template>

      <ul v-if="errors.length" class="device-errors" role="alert" data-test="errors">
        <li v-for="(e, i) in errors" :key="i">{{ e }}</li>
      </ul>

      <div class="scenario-buttons">
        <button type="button" class="scenario-button scenario-button--primary" data-test="save" :disabled="busy" @click="save">
          {{ busy ? 'Сохранение…' : 'Сохранить' }}
        </button>
        <button v-if="!isNew" type="button" class="scenario-button scenario-button--danger" data-test="delete" :disabled="busy" @click="remove">Удалить</button>
      </div>
      <p class="notification-hint">
        Node-RED сохранит резервную копию devices.json, проверит описание и перечитает его.
      </p>
    </template>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import { toForm, fromForm, emptyForm, emptyPoint, checkForm, REQUESTS, TYPES } from '@/utils/deviceModel';

const CODE_MESSAGES = {
  CHANGED: 'Это устройство изменилось в Node-RED, пока вы его редактировали.',
  CONFLICT: 'Описание устройств изменилось, пока вы редактировали (в Node-RED или другим пользователем). Описание обновлено — проверьте и сохраните ещё раз.',
  NODERED_OFFLINE: 'Node-RED объекта не подключён к серверу — сохранить нельзя.',
  TIMEOUT: 'Node-RED не ответил вовремя. Проверьте, сохранилось ли устройство, обновив список.',
  BUSY: 'Node-RED ещё применяет предыдущую правку. Повторите через несколько секунд.',
  EXISTS: 'Устройство с таким id уже есть.',
  NOT_FOUND: 'Устройство уже удалено или переименовано.',
  INVALID: 'Node-RED не принял описание:',
};

export default {
  name: 'DeviceEditor',
  props: { deviceId: { type: String, default: null } },
  data() {
    return {
      form: null,
      initial: '',
      jsonMode: false,
      jsonText: '',
      errors: [],
      busy: false,
      showAdvanced: false,
      openPoints: {},
      leaveWarning: false,
      notFound: false,
      fromScan: false,
      base: null, // устройство из devices.json, с которого начат черновик (JSON) — сверка перед сохранением
      requests: REQUESTS,
      types: TYPES,
      notifyOptions: [
        { value: 'default', label: 'Как в defaults' },
        { value: 'on', label: 'Да' },
        { value: 'off', label: 'Нет' },
      ],
      numFields: [
        { key: 'decimals', label: 'Знаков после запятой', placeholder: 'как есть' },
        { key: 'deadband', label: 'Зона нечувствительности', placeholder: '0' },
        { key: 'scale', label: 'Множитель', placeholder: '1' },
        { key: 'offset', label: 'Сдвиг', placeholder: '0' },
        { key: 'republishSec', label: 'Повтор, с', placeholder: '300' },
        { key: 'min', label: 'Минимум', placeholder: '—' },
        { key: 'max', label: 'Максимум', placeholder: '—' },
      ],
    };
  },
  computed: {
    ...mapGetters('devices', ['loaded', 'manifest', 'rooms', 'rawDevices', 'rawById', 'pointOwners']),
    isNew() {
      return !this.deviceId;
    },
    roomOptions() {
      const list = Object.entries(this.rooms || {}).map(([key, r]) => ({ key, label: `${r?.title || key} (${key})` }));
      if (!this.rooms?.common) list.push({ key: 'common', label: 'Общие (common)' });
      return list;
    },
    dirty() {
      if (!this.form) return false;
      if (this.jsonMode && this.jsonText === null) return true; // jsonText — зависимость в режиме JSON
      return this.snapshot() !== this.initial;
    },
  },
  watch: {
    manifest: { immediate: true, handler() { this.load(); } },
    deviceId() {
      this.form = null;
      this.load();
    },
  },
  mounted() {
    if (!this.loaded) this.$store.dispatch('devices/request')?.catch?.(() => {});
  },
  methods: {
    // Черновик загружается один раз: новое описание (после чужой правки) не затирает ввод
    load() {
      if (this.form || !this.manifest) return;
      if (this.isNew) {
        // Черновик из поиска устройств: имена и комнату проверяет человек
        const draft = this.$store.getters['devices/draft'];
        this.fromScan = Boolean(draft);
        this.form = draft ? toForm(draft) : emptyForm();
        if (draft) this.$store.commit('devices/SET_DRAFT', null);
      } else {
        const raw = this.rawById(this.deviceId);
        if (!raw) {
          this.notFound = true;
          return;
        }
        this.form = toForm(raw);
        this.base = JSON.stringify(raw);
      }
      this.notFound = false;
      // Черновик из поиска ещё не сохранён — выход без сохранения предупреждает
      this.initial = this.fromScan ? '' : this.snapshot();
    },
    snapshot() {
      // В обоих режимах — одно представление: сравнение «есть изменения» не зависит от режима
      if (!this.jsonMode) return JSON.stringify(fromForm(this.form).device);
      try {
        return JSON.stringify(JSON.parse(this.jsonText));
      } catch (e) {
        return this.jsonText;
      }
    },
    toggle(i) {
      this.openPoints = { ...this.openPoints, [i]: !this.openPoints[i] };
    },
    addPoint() {
      this.form.points.push(emptyPoint());
    },
    defaultsHint(key, none) {
      const v = this.manifest?.config?.defaults?.[key];
      return v === undefined ? none : `${v} (defaults)`;
    },
    setJsonMode(on) {
      if (on === this.jsonMode) return;
      this.errors = [];
      if (on) {
        const { device, errors } = fromForm(this.form);
        if (errors.length) {
          this.errors = errors;
          return;
        }
        this.jsonText = JSON.stringify(device, null, 2);
        this.jsonMode = true;
      } else {
        const device = this.parseJsonText();
        if (!device) return;
        this.form = toForm(device);
        this.jsonMode = false;
      }
    },
    parseJsonText() {
      try {
        const v = JSON.parse(this.jsonText);
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('нужен объект { "id": … }');
        return v;
      } catch (e) {
        this.errors = [`JSON: ${e.message}`];
        return null;
      }
    },
    currentDevice() {
      if (this.jsonMode) {
        const device = this.parseJsonText();
        return device ? { device, form: toForm(device) } : null;
      }
      const { device, errors } = fromForm(this.form);
      if (errors.length) {
        this.errors = errors;
        return null;
      }
      return { device, form: this.form };
    },
    async save() {
      this.errors = [];
      this.leaveWarning = false;
      const cur = this.currentDevice();
      if (!cur) return;
      const errors = checkForm(cur.form, {
        pointOwners: this.pointOwners,
        rooms: this.rooms,
        originalId: this.deviceId,
        existingIds: this.rawDevices.map((d) => String(d?.id)),
      });
      if (errors.length) {
        this.errors = errors;
        return;
      }
      // Устройство изменили в Node-RED (или другой пользователь), пока открыт редактор: описание
      // уже обновлено, и версия совпадёт — без этой сверки чужая правка молча затёрлась бы.
      if (this.staleDraft()) return;
      const change = this.isNew
        ? { action: 'add', device: cur.device }
        : { action: 'edit', id: this.deviceId, device: cur.device };
      await this.send(change, `Устройство ${cur.device.id} сохранено`);
    },
    staleDraft() {
      if (this.isNew) return false;
      const raw = this.rawById(this.deviceId);
      const now = raw ? JSON.stringify(raw) : null;
      if (now === this.base) return false;
      this.base = now;
      this.errors = now
        ? [CODE_MESSAGES.CHANGED, 'Нажмите «Сохранить» ещё раз, чтобы записать вашу версию, или «← Устройства», чтобы отказаться от неё.']
        : [CODE_MESSAGES.NOT_FOUND];
      return true;
    },
    async remove() {
      if (!window.confirm(`Удалить устройство ${this.deviceId}?\n\nNode-RED сохранит резервную копию devices.json.`)) return;
      this.errors = [];
      await this.send({ action: 'delete', id: this.deviceId }, `Устройство ${this.deviceId} удалено`);
    },
    async send(change, okMessage) {
      this.busy = true;
      try {
        const r = await this.$store.dispatch('devices/save', change);
        this.initial = this.snapshot();
        if (change.device) this.base = JSON.stringify(change.device);
        const extra = r?.warnings?.length ? ` Замечаний в файле: ${r.warnings.length}.` : '';
        this.$store.dispatch('popup/show', { message: `${okMessage}.${extra}`, type: 'info', duration: 3000 });
        this.$router.push('/devices');
      } catch (e) {
        const head = CODE_MESSAGES[e.code] || e.message || 'Не сохранено';
        this.errors = [head, ...(e.warnings || [])];
        if (e.code === 'CONFLICT') this.reloadAfterConflict();
      } finally {
        this.busy = false;
      }
    },
    // После CONFLICT придёт новое описание; черновик остаётся, а исходник для сравнения — новый
    reloadAfterConflict() {
      const unwatch = this.$watch('manifest', () => {
        unwatch();
        if (!this.isNew && !this.rawById(this.deviceId)) this.errors.push('Устройство удалено в новой версии описания.');
      });
    },
    goBack() {
      if (this.dirty && !this.leaveWarning) {
        this.leaveWarning = true;
        return;
      }
      this.$router.push('/devices');
    },
  },
};
</script>
