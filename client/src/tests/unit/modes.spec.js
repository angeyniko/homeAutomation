// Режимы работы: utils/modes (где используется), модуль store modes, экран ModeList,
// условие «режим» в модели и редакторе сценария.
jest.mock('@/store/modules/logger', () => ({ info: jest.fn(), dev: jest.fn(), warn: jest.fn(), error: jest.fn() }));

import { mount, flushPromises } from '@vue/test-utils';
import { createStore } from 'vuex';
import modesModule from '@/store/modules/modes';
import scenariosModule from '@/store/modules/scenarios';
import ModeList from '@/components/ModeList.vue';
import ScenarioCondition from '@/components/ScenarioCondition.vue';
import { modesUsage, partnersOf } from '@/utils/modes';
import { describeCondition, validateDraft, emptyScenario } from '@/utils/scenarioModel';
import { TEMPLATES } from '@/utils/scenarioTemplates';

const SC = {
  guard: { id: 'guard', title: 'Охрана: движение', enabled: true, when: { all: [{ mode: 'guard' }, { point: { room: 'room01', item: 'dMove01' }, op: 'eq', value: true }] }, then: [{ notify: 'x' }] },
  away: { id: 'away', title: 'Никого нет', enabled: false, when: { any: [{ not: { mode: 'home' } }, { mode: 'home' }] }, then: [{ notify: 'y' }] },
  eco: { id: 'eco', title: 'Эко', enabled: true, when: { not: { not: { mode: 'eco' } } }, then: [{ notify: 'z' }] },
  plain: { id: 'plain', title: 'Без режима', when: { time: { from: '10:00', to: '11:00' } }, then: [{ notify: 'w' }] },
};

describe('utils/modes', () => {
  test('modesUsage: включён, выключен (НЕ), оба, двойное НЕ; сценарий без режима не попадает', () => {
    const u = modesUsage(Object.values(SC));
    expect(u.guard).toEqual([{ id: 'guard', title: 'Охрана: движение', enabled: true, when: 'on' }]);
    expect(u.home).toEqual([{ id: 'away', title: 'Никого нет', enabled: false, when: 'both' }]);
    expect(u.eco).toEqual([{ id: 'eco', title: 'Эко', enabled: true, when: 'on' }]);
    expect(u.normal).toEqual([]);
  });

  test('пары взаимоисключения', () => {
    expect(partnersOf('guard')).toEqual(['home']);
    expect(partnersOf('normal')).toEqual(['eco']);
  });

  test('модель сценария: описание и проверка условия «режим»; шаблоны с режимами', () => {
    expect(describeCondition({ all: [{ mode: 'guard' }, { not: { mode: 'home' } }] }, [])).toBe('(режим «Охрана» И НЕ режим «Все дома»)');
    const d = { ...emptyScenario(), title: 'x', when: { all: [{ mode: 'party' }] }, then: [{ notify: 'a' }] };
    expect(validateDraft(d)).toBe('Режим: выберите режим работы');
    expect(validateDraft({ ...d, when: { all: [{ mode: 'eco' }] } })).toBe('');
    const guard = TEMPLATES.find((t) => t.key === 'guard').build([{ key: 'room01|dMove01', room: 'room01', item: 'dMove01', section: 'sensors', type: 'bool' }]);
    expect(guard.when.all[0]).toEqual({ mode: 'guard' });
    expect(guard.when.all[1].point).toEqual({ room: 'room01', item: 'dMove01' });
  });
});

function makeStore({ level = 2 } = {}) {
  const sent = [];
  const popup = jest.fn();
  const store = createStore({
    modules: {
      modes: modesModule,
      scenarios: scenariosModule,
      websocket: { namespaced: true, actions: { send: (_, m) => { sent.push(m); return null; } } },
      popup: { namespaced: true, actions: { show: (_, p) => popup(p) } },
      notifications: { namespaced: true, getters: { items: () => ({
        a: { roomTitle: 'Прихожая', title: 'Движение', modes: ['guard', 'eco'] }, b: { roomTitle: 'Кухня', title: 'Протечка' },
      }) } },
    },
    getters: { dID: () => 'igumen', level: () => level },
  });
  store.commit('modes/RESET');
  store.commit('scenarios/RESET');
  const reply = (payload) => store.dispatch('modes/handleResponse', { type: 'response', request: 'modesSuccess', payload });
  return { store, sent, popup, reply };
}

describe('store/modes', () => {
  test('request — get/modes; response/modes — состояние', async () => {
    const { store, sent } = makeStore();
    await store.dispatch('modes/request');
    expect(sent).toEqual([{ type: 'get', request: 'modes', name: 'igumen', payload: {} }]);
    expect(store.getters['modes/loaded']).toBe(false);
    await store.dispatch('modes/handleResponse', { request: 'modes', payload: { active: ['guard'], changedBy: 'ivan', changedAt: 't', source: 'telegram', history: [{ t: 't' }] } });
    expect(store.getters['modes/active']).toEqual(['guard']);
    expect(store.getters['modes/isActive']('guard')).toBe(true);
    expect(store.getters['modes/lastChange']).toEqual({ at: 't', by: 'ivan', source: 'telegram' });
  });

  test('toggle — post/modes { mode, on }, ответ modesSuccess; ошибка — отклонение и перезапрос', async () => {
    const { store, sent, reply } = makeStore();
    const p = store.dispatch('modes/toggle', { mode: 'guard', on: true });
    await flushPromises();
    expect(sent.at(-1)).toEqual({ type: 'post', request: 'modes', name: 'igumen', payload: { mode: 'guard', on: true } });
    await reply({ changed: true, active: ['guard'], delivered: 1 });
    await expect(p).resolves.toEqual({ changed: true, active: ['guard'], delivered: 1 });

    const p2 = store.dispatch('modes/toggle', { mode: 'eco', on: true });
    await flushPromises();
    await store.dispatch('modes/handleError', { message: 'Нельзя', code: 'MODE_CONFLICT' });
    await expect(p2).rejects.toMatchObject({ message: 'Нельзя', code: 'MODE_CONFLICT' });
    expect(sent.at(-1)).toMatchObject({ type: 'get', request: 'modes' });
  });
});

describe('ModeList', () => {
  function mountList(opts = {}) {
    const ctx = makeStore(opts);
    const push = jest.fn();
    ctx.store.commit('modes/SET', {
      active: ['home', 'eco'], changedAt: '2026-12-18T18:00:00.000Z', changedBy: 'olga', source: 'telegram',
      history: [{ t: '2026-12-18T18:00:00.000Z', by: 'olga', source: 'telegram', mode: 'eco', on: true }],
    });
    ctx.store.commit('scenarios/SET_DATA', { settings: {}, scenarios: SC });
    const w = mount(ModeList, { global: { plugins: [ctx.store], mocks: { $store: ctx.store, $router: { push } } } });
    return { ...ctx, w, push };
  }

  test('режимы, отметки включённых, пары, последнее изменение; запросы при открытии', async () => {
    const { w, sent } = mountList();
    await flushPromises();
    expect(sent.map((m) => m.request)).toEqual(['modes', 'scenarios']);
    expect(w.find('[data-test="mode-home"]').classes()).toContain('mode-card--on');
    expect(w.find('[data-test="mode-guard"]').classes()).not.toContain('mode-card--on');
    expect(w.find('[data-test="mode-guard"] [data-test="pair"]').text()).toBe('Не вместе с «Все дома»');
    expect(w.find('[data-test="last-change"]').text()).toContain('— olga (Telegram)');
    expect(w.find('[data-test="mode-guard"] [data-test="notif-usage"]').text()).toBe('Уведомления: Прихожая · Движение');
    expect(w.find('[data-test="mode-home"] [data-test="notif-usage"]').exists()).toBe(false);
  });

  test('где используется: число, список со ссылками и пометками; без сценариев — надпись', async () => {
    const { w, push } = mountList();
    expect(w.find('[data-test="mode-guard"] [data-test="usage"]').text()).toContain('Используется в 1 сценарии');
    expect(w.find('[data-test="mode-normal"] [data-test="usage-none"]').exists()).toBe(true);
    await w.find('[data-test="mode-home"] [data-test="usage"]').trigger('click');
    const list = w.find('[data-test="mode-home"] [data-test="usage-list"]');
    expect(list.text()).toContain('Никого нет');
    expect(list.text()).toContain('при включённом и выключенном · сценарий выключен');
    await w.find('[data-test="usage-away"]').trigger('click');
    expect(push).toHaveBeenCalledWith('/scenarios/away');
  });

  test('переключатель — modes/toggle; Node-RED не подключён — предупреждение', async () => {
    const { w, sent, reply, popup } = mountList();
    await w.find('[data-test="mode-guard"] [data-test="toggle"]').setValue(true);
    await flushPromises();
    expect(sent.at(-1)).toEqual({ type: 'post', request: 'modes', name: 'igumen', payload: { mode: 'guard', on: true } });
    expect(w.find('[data-test="mode-eco"] [data-test="toggle"]').element.disabled).toBe(true); // ждём ответа
    await reply({ changed: true, active: ['guard', 'eco'], delivered: 0 });
    await flushPromises();
    expect(popup).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  test('уровень 1: переключатели недоступны, сценарии не запрашиваются', async () => {
    const { w, sent } = mountList({ level: 1 });
    await flushPromises();
    expect(sent.map((m) => m.request)).toEqual(['modes']);
    expect(w.find('[data-test="mode-home"] [data-test="toggle"]').element.disabled).toBe(true);
    expect(w.find('[data-test="usage"]').exists()).toBe(false);
    expect(w.find('[data-test="readonly"]').exists()).toBe(true);
  });

  test('журнал изменений раскрывается', async () => {
    const { w } = mountList();
    await w.find('[data-test="history"]').trigger('click');
    expect(w.find('[data-test="history-list"]').text()).toContain('Эко — вкл');
  });
});

describe('ScenarioCondition: режим', () => {
  test('добавить условие «режим», выбрать режим, «НЕ»', async () => {
    const w = mount(ScenarioCondition, { props: { node: { all: [] }, options: [], root: true } });
    await w.find('[data-test="add-mode"]').trigger('click');
    expect(w.emitted('update').at(-1)[0]).toEqual({ all: [{ mode: 'guard' }] });
    const leaf = mount(ScenarioCondition, { props: { node: { mode: 'guard' }, options: [] } });
    expect(leaf.find('[data-test="mode-guard"]').classes()).toContain('active');
    await leaf.find('[data-test="mode-eco"]').trigger('click');
    expect(leaf.emitted('update').at(-1)[0]).toEqual({ mode: 'eco' });
    await leaf.find('[data-test="not"]').trigger('click');
    expect(leaf.emitted('update').at(-1)[0]).toEqual({ not: { mode: 'guard' } });
  });
});
