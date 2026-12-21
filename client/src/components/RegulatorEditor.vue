<!-- components/RegulatorEditor.vue -->
<!-- Редактор регулятора (/regulators/new?template=<ключ> и /regulators/:id, уровень 3).
     Разделы: основное (комната, что регулируем, работает / тест), измерение (датчики и свёртка),
     уставка (точка или число, пределы, зона нечувствительности, смещения по периодам суток и
     режимам), каналы нагрева и охлаждения (RegulatorChannel), надёжность. «Сохранить» ждёт ответа
     сервера (regulators/save). Формат — docs/regulators.md. -->
<template>
  <div class="scenario-page">
    <div class="scenario-toolbar">
      <button type="button" class="notification-chip" data-test="back" @click="goBack">← Регулирование</button>
      <h3>{{ isNew ? 'Новый регулятор' : 'Регулятор' }}</h3>
    </div>
    <p v-if="leaveWarning" class="notification-hint warning" data-test="leave-warning">Изменения не сохранены. Нажмите «← Регулирование» ещё раз, чтобы выйти без сохранения.</p>

    <p v-if="!draft && !notFound" class="notification-hint">Загрузка…</p>
    <p v-else-if="notFound" class="notification-error" data-test="not-found">Регулятор не найден — возможно, его удалили.</p>

    <template v-else>
      <p v-if="stateLine" class="regulator-state" :class="stateClass" data-test="state">Сейчас: {{ stateLine.line }}</p>

      <!-- Основное -->
      <section class="settings-group scenario-section">
        <h3 class="settings-group-title">Основное</h3>
        <input v-model="draft.title" class="scenario-text" type="text" maxlength="100" placeholder="Название" aria-label="Название" data-test="title" />
        <div class="scenario-option">
          <span>Комната</span>
          <select v-model="draft.room" aria-label="Комната" data-test="room">
            <option value="" disabled>Выберите комнату</option>
            <option v-for="r in rooms" :key="r.key" :value="r.key">{{ r.title }}</option>
          </select>
        </div>
        <div class="notification-chips">
          <button
            v-for="k in kinds"
            :key="k.value"
            type="button"
            class="notification-chip"
            :class="{ active: draft.kind === k.value }"
            :data-test="`kind-${k.value}`"
            @click="draft.kind = k.value"
          >{{ k.label }}</button>
        </div>
        <label class="notification-switch">
          <input v-model="draft.enabled" type="checkbox" data-test="enabled" />
          <span class="notification-switch-track" aria-hidden="true"></span>
          <span>{{ draft.enabled ? 'Включён' : 'Выключен' }}</span>
        </label>
        <div class="notification-chips">
          <button type="button" class="notification-chip" :class="{ active: draft.mode === 'active' }" data-test="mode-active" @click="draft.mode = 'active'">Работает</button>
          <button type="button" class="notification-chip" :class="{ active: draft.mode === 'test' }" data-test="mode-test" @click="draft.mode = 'test'">Тест</button>
        </div>
        <p class="notification-hint">{{ draft.mode === 'test'
          ? 'Тест: сервер считает и пишет в журнал, что сделал бы, — команд нет. Строка «Сейчас» показывает расчёт.'
          : 'Регулятор управляет устройствами.' }}</p>
      </section>

      <!-- Измерение -->
      <section class="settings-group scenario-section" data-test="measure">
        <h3 class="settings-group-title">Что измеряем</h3>
        <div v-for="(p, i) in draft.measure.points" :key="i" class="notification-row">
          <ScenarioPointSelect
            :model-value="p"
            :options="sensors"
            :label="`Датчик ${i + 1}`"
            placeholder="Выберите датчик"
            :data-test="`sensor-${i}`"
            @update:model-value="setSensor(i, $event)"
          />
          <button type="button" class="notification-remove" :aria-label="`Убрать датчик ${i + 1}`" @click="removeSensor(i)">✕</button>
        </div>
        <button v-if="draft.measure.points.length < 8" type="button" class="notification-add" data-test="add-sensor" @click="addSensor">+ Датчик</button>
        <div v-if="draft.measure.points.length > 1" class="notification-chips">
          <button
            v-for="a in aggregates"
            :key="a.value"
            type="button"
            class="notification-chip"
            :class="{ active: draft.measure.aggregate === a.value }"
            :data-test="`agg-${a.value}`"
            @click="draft.measure.aggregate = a.value"
          >{{ a.label }}</button>
        </div>
        <div class="scenario-option">
          <span>Значение датчика устаревает через</span>
          <DurationInput v-model="draft.measure.staleSec" :default-unit="60" label="Устаревание данных" />
        </div>
      </section>

      <!-- Уставка -->
      <section class="settings-group scenario-section" data-test="setpoint">
        <h3 class="settings-group-title">Уставка</h3>
        <div class="notification-chips">
          <button type="button" class="notification-chip" :class="{ active: draft.setpointKind === 'point' }" data-test="sp-point" @click="draft.setpointKind = 'point'">Уставка комнаты</button>
          <button type="button" class="notification-chip" :class="{ active: draft.setpointKind === 'value' }" data-test="sp-value" @click="draft.setpointKind = 'value'">Число</button>
        </div>
        <ScenarioPointSelect
          v-if="draft.setpointKind === 'point'"
          v-model="draft.setpointPoint"
          :options="setpoints"
          label="Уставка"
          placeholder="Выберите уставку"
          data-test="sp-select"
        />
        <div v-else class="notification-row">
          <input v-model.number="draft.setpointValue" type="number" step="0.5" aria-label="Уставка" data-test="sp-number" />
          <span>{{ unit }}</span>
        </div>
        <p class="notification-hint">Уставку комнаты пользователь меняет как обычно — на плашке или командой /set в Telegram.</p>
        <div class="notification-row">
          <span>Зона нечувствительности ±</span>
          <input v-model.number="draft.deadband" type="number" min="0" max="10" step="0.1" aria-label="Зона нечувствительности" data-test="deadband" />
          <span>{{ unit }}</span>
        </div>
        <div class="notification-row">
          <span>Действующая уставка от</span>
          <input v-model.number="draft.limits.min" type="number" step="0.5" aria-label="Уставка не ниже" data-test="limit-min" />
          <span>до</span>
          <input v-model.number="draft.limits.max" type="number" step="0.5" aria-label="Уставка не выше" data-test="limit-max" />
        </div>
        <div class="scenario-option">
          <span>Смещение по времени суток</span>
          <div v-for="p in settings.periods" :key="p.id" class="notification-row">
            <span>{{ p.title }} ({{ p.from }}–{{ p.to }})</span>
            <input
              :value="draft.offsets.periods[p.id] ?? ''"
              type="number"
              step="0.5"
              placeholder="0"
              :aria-label="`Смещение: ${p.title}`"
              :data-test="`period-${p.id}`"
              @input="setOffset('periods', p.id, $event.target.value)"
            />
          </div>
          <p v-if="!settings.periods.length" class="notification-hint">Периоды суток задаются на экране «Регулирование» → «Сезон и периоды суток».</p>
        </div>
        <div class="scenario-option">
          <span>Смещение по режиму работы</span>
          <div v-for="m in modes" :key="m.id" class="notification-row">
            <span>{{ m.icon }} {{ m.title }}</span>
            <input
              :value="draft.offsets.modes[m.id] ?? ''"
              type="number"
              step="0.5"
              placeholder="0"
              :aria-label="`Смещение: ${m.title}`"
              :data-test="`mode-${m.id}`"
              @input="setOffset('modes', m.id, $event.target.value)"
            />
          </div>
        </div>
      </section>

      <!-- Каналы -->
      <div class="scenario-option">
        <span>Сезон для этого регулятора</span>
        <select v-model="draft.season" aria-label="Сезон" data-test="season">
          <option value="object">Как у объекта ({{ objectSeason }})</option>
          <option v-for="s in seasons" :key="s.value" :value="s.value">{{ s.label }} — {{ s.hint }}</option>
        </select>
      </div>
      <RegulatorChannel
        v-for="c in channelList"
        :key="c.key"
        :channel-key="c.key"
        :title="c.title"
        :hint="channelHint(c.key, draft.kind)"
        :channel="draft[c.key]"
        :options="points"
        @update="draft[c.key] = $event"
      />

      <!-- Надёжность -->
      <section class="settings-group scenario-section">
        <h3 class="settings-group-title scenario-collapse" data-test="advanced" @click="showAdvanced = !showAdvanced">
          Надёжность {{ showAdvanced ? '▾' : '▸' }}
        </h3>
        <template v-if="showAdvanced">
          <div class="scenario-option">
            <span>Нет данных датчиков</span>
            <div class="notification-chips">
              <button type="button" class="notification-chip" :class="{ active: draft.onNoData === 'hold' }" @click="draft.onNoData = 'hold'">Ничего не менять</button>
              <button type="button" class="notification-chip" :class="{ active: draft.onNoData === 'off' }" data-test="nodata-off" @click="draft.onNoData = 'off'">Выключить нагрев и охлаждение</button>
            </div>
          </div>
          <div class="notification-row">
            <span>Нужно датчиков с данными, не меньше</span>
            <input v-model.number="draft.measure.minValid" type="number" min="1" max="8" step="1" aria-label="Датчиков с данными" data-test="min-valid" />
          </div>
          <div class="scenario-option">
            <span>Пересчитывать каждые</span>
            <DurationInput v-model="draft.periodSec" :default-unit="60" label="Период расчёта" />
          </div>
          <div class="scenario-option">
            <span>Включено не меньше</span>
            <DurationInput :model-value="draft.options.minOnSec" placeholder="0" :default-unit="60" label="Включено не меньше" @update:model-value="setOpt('minOnSec', $event)" />
          </div>
          <div class="scenario-option">
            <span>Выключено не меньше</span>
            <DurationInput :model-value="draft.options.minOffSec" placeholder="0" :default-unit="60" label="Выключено не меньше" @update:model-value="setOpt('minOffSec', $event)" />
          </div>
          <div class="scenario-option">
            <span>Повторять команды каждые (ИК-пульт без обратной связи)</span>
            <DurationInput :model-value="draft.options.repeatSec" placeholder="не повторять" :default-unit="60" label="Повтор" @update:model-value="setOpt('repeatSec', $event)" />
          </div>
          <div class="scenario-option">
            <span>Пауза после ручного управления</span>
            <DurationInput
              :model-value="draft.options.manualOverrideSec"
              :placeholder="`${overrideDefault} (общая)`"
              :default-unit="60"
              label="Пауза после ручного управления"
              @update:model-value="setOpt('manualOverrideSec', $event)"
            />
          </div>
          <div class="notification-row">
            <span>Приоритет</span>
            <input v-model.number="draft.priority" type="number" min="0" max="100" step="1" aria-label="Приоритет" data-test="priority" />
          </div>
          <p class="notification-hint">Сценарий со старшим приоритетом (защита — 90) может перехватить выход регулятора (60).</p>
        </template>
      </section>

      <section class="settings-group scenario-section scenario-summary" data-test="summary">
        <h3 class="settings-group-title">Итог</h3>
        <p v-for="(line, i) in summary" :key="i">{{ line }}</p>
      </section>

      <p v-if="error" class="notification-error" role="alert" data-test="error">{{ error }}</p>
      <div class="scenario-buttons">
        <button type="button" class="scenario-button scenario-button--primary" :disabled="saving" data-test="save" @click="save">
          {{ saving ? 'Сохранение…' : 'Сохранить' }}
        </button>
        <button v-if="!isNew" type="button" class="scenario-button scenario-button--danger" :disabled="saving" data-test="delete" @click="remove">
          {{ confirmDelete ? 'Точно удалить?' : 'Удалить' }}
        </button>
      </div>
    </template>
  </div>
</template>

<script>
import { mapGetters } from 'vuex';
import DurationInput from './DurationInput.vue';
import ScenarioPointSelect from './ScenarioPointSelect.vue';
import RegulatorChannel from './RegulatorChannel.vue';
import { pointOptions, formatDuration, ROOM_KEY_RE } from '@/utils/scenarioModel';
import { MODES } from '@/utils/modes';
import {
  fromTemplate, toEditor, fromEditor, validateDraft, describeRegulator, describeState, sensorsOf, setpointsOf,
  KINDS, AGGREGATES, SEASONS, SEASON_TEXT, channelsFor, unitOf,
} from '@/utils/regulatorModel';
import logger from '@/store/modules/logger.js';

const CHANNEL_HINTS = {
  heat: 'Включается, когда измерение ниже уставки на зону нечувствительности, выключается выше уставки на неё же.',
  cool: 'Включается, когда измерение выше уставки на зону нечувствительности, выключается ниже уставки на неё же.',
};
const HUMIDITY_HINTS = {
  heat: 'Увлажнитель: включается, когда влажность ниже уставки на зону нечувствительности.',
  cool: 'Вытяжка или осушитель: включается, когда влажность выше уставки на зону нечувствительности. Сезон влажности — обычно «Межсезонье»: оба канала разрешены всегда.',
};

export default {
  name: 'RegulatorEditor',
  components: { DurationInput, ScenarioPointSelect, RegulatorChannel },
  props: {
    regulatorId: { type: String, default: null },
    template: { type: String, default: 'empty' },
  },
  emits: [],

  data() {
    return {
      draft: null,
      initial: '',
      notFound: false,
      error: '',
      saving: false,
      confirmDelete: false,
      leaveWarning: false,
      showAdvanced: false,
      kinds: KINDS,
      aggregates: AGGREGATES,
      seasons: SEASONS,
      modes: MODES,
    };
  },

  computed: {
    channelList() {
      return channelsFor(this.draft?.kind);
    },
    ...mapGetters(['dID']),
    ...mapGetters('config', ['getConfig']),
    ...mapGetters('sortParams', ['getSensorTitle', 'getUnit']),
    ...mapGetters('regulators', ['loaded', 'byId', 'settings', 'stateOf', 'runtime']),

    isNew() {
      return !this.regulatorId;
    },
    config() {
      return this.getConfig(this.dID) || {};
    },
    points() {
      return pointOptions(this.config, { titleOf: this.getSensorTitle, unitOf: this.getUnit });
    },
    rooms() {
      return Object.entries(this.config)
        .filter(([k, v]) => ROOM_KEY_RE.test(k) && v && typeof v === 'object')
        .map(([key, v]) => ({ key, title: v.title || key }))
        .sort((a, b) => a.key.localeCompare(b.key));
    },
    sensors() {
      return sensorsOf(this.points);
    },
    setpoints() {
      return setpointsOf(this.points);
    },
    unit() {
      return unitOf(this.draft?.kind);
    },
    objectSeason() {
      const s = this.runtime?.season || this.settings.season;
      return SEASON_TEXT[s] || (s === 'auto' ? 'авто' : s);
    },
    dirty() {
      return !!this.draft && JSON.stringify(this.draft) !== this.initial;
    },
    summary() {
      return describeRegulator(fromEditor(this.draft), this.points, this.settings);
    },
    overrideDefault() {
      return formatDuration(this.settings.manualOverrideSec);
    },
    stateLine() {
      if (this.isNew) return null;
      const st = this.stateOf(this.regulatorId);
      return st ? describeState(st, this.draft?.kind) : null;
    },
    stateClass() {
      return {
        'regulator-state--heat': this.stateLine?.demand === 'heat',
        'regulator-state--cool': this.stateLine?.demand === 'cool',
        'regulator-state--problem': this.stateLine?.problem,
      };
    },
  },

  watch: {
    loaded: { immediate: true, handler: 'init' },
    dirty() {
      this.leaveWarning = false;
    },
  },

  created() {
    if (!this.loaded) {
      this.$store.dispatch('regulators/request').catch((e) => logger.warn('[RegulatorEditor] запрос регуляторов:', e.message));
    }
    if (!this.isNew) this.$store.dispatch('regulators/requestState').catch(() => {});
  },

  methods: {
    init() {
      if (this.draft) return;
      if (this.isNew) {
        this.draft = toEditor(fromTemplate(this.template, this.points));
      } else {
        if (!this.loaded) return;
        const reg = this.byId(this.regulatorId);
        if (!reg) {
          this.notFound = true;
          return;
        }
        this.draft = toEditor(reg);
        this.showAdvanced = Object.keys(this.draft.options).length > 0 || this.draft.onNoData !== 'hold';
      }
      this.initial = this.isNew ? '' : JSON.stringify(this.draft);
    },

    channelHint(key, kind) {
      return (kind === 'humidity' ? HUMIDITY_HINTS : CHANNEL_HINTS)[key];
    },
    addSensor() {
      this.draft.measure.points = [...this.draft.measure.points, { room: this.draft.room || '', item: '' }];
    },
    setSensor(i, ref) {
      const list = [...this.draft.measure.points];
      list[i] = { room: ref.room, item: ref.item };
      this.draft.measure.points = list;
    },
    removeSensor(i) {
      this.draft.measure.points = this.draft.measure.points.filter((_, j) => j !== i);
      if (this.draft.measure.minValid > Math.max(1, this.draft.measure.points.length)) this.draft.measure.minValid = 1;
    },
    setOffset(group, id, raw) {
      const map = { ...this.draft.offsets[group] };
      if (raw === '' || !Number.isFinite(Number(raw))) delete map[id];
      else map[id] = Number(raw);
      this.draft.offsets = { ...this.draft.offsets, [group]: map };
    },
    setOpt(key, value) {
      const options = { ...this.draft.options, [key]: value };
      if (value === null || value === undefined) delete options[key];
      this.draft.options = options;
    },

    goBack() {
      if (this.dirty && !this.leaveWarning) {
        this.leaveWarning = true;
        return;
      }
      this.$router.push('/regulators');
    },

    async save() {
      this.error = validateDraft(this.draft);
      if (this.error) return;
      this.saving = true;
      try {
        await this.$store.dispatch('regulators/save', { action: this.isNew ? 'create' : 'edit', configData: fromEditor(this.draft) });
        this.initial = JSON.stringify(this.draft);
        this.$store.dispatch('popup/show', { message: 'Регулятор сохранён', type: 'success', duration: 2000 });
        this.$router.push('/regulators');
      } catch (e) {
        this.error = e.message;
      } finally {
        this.saving = false;
      }
    },

    async remove() {
      if (!this.confirmDelete) {
        this.confirmDelete = true;
        return;
      }
      this.saving = true;
      try {
        await this.$store.dispatch('regulators/save', { action: 'delete', configData: { id: this.draft.id } });
        this.initial = JSON.stringify(this.draft);
        this.$store.dispatch('popup/show', { message: 'Регулятор удалён', type: 'success', duration: 2000 });
        this.$router.push('/regulators');
      } catch (e) {
        this.error = e.message;
      } finally {
        this.saving = false;
        this.confirmDelete = false;
      }
    },
  },
};
</script>
