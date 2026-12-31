// src/tests/unit/SetpointScreen.spec.js
// Экран изменения значения: числовая уставка (кнопки −/+, границы) и вкл/выкл (переключение нажатием на круг).
import { mount } from '@vue/test-utils';
import SetpointScreen from '@/components/SetpointScreen.vue';

const make = (props) => mount(SetpointScreen, {
  props: { roomTitle: 'Зал', paramTitle: 'Реле', ...props },
  global: { stubs: { teleport: true } },
  attachTo: document.body,
});

describe('SetpointScreen', () => {
  test('реле на телефоне: нет кнопок −/+, есть подсказка; нажатие на круг переключает', async () => {
    const w = make({ setPoint: 'OFF', actualValue: 'OFF', mobile: true });
    expect(w.find('.setpoint-btn').exists()).toBe(false);
    expect(w.find('[data-test="setpoint-hint"]').text()).toContain('Нажмите на круг');
    const ring = w.find('[data-test="setpoint-ring"]');
    expect(ring.attributes('role')).toBe('switch');
    expect(ring.attributes('aria-checked')).toBe('false');
    await ring.trigger('click');
    expect(w.emitted('update-value')).toEqual([[true]]);
    expect(w.find('.setpoint-value-large').text()).toBe('ON');
    expect(w.find('[data-test="setpoint-ring"]').attributes('aria-checked')).toBe('true');
    w.unmount();
  });

  test('реле: Enter и пробел переключают; фактическое значение подписано «сейчас»', async () => {
    const w = make({ setPoint: true, actualValue: true, mobile: false });
    expect(w.find('[data-test="setpoint-actual"]').text()).toMatch(/сейчас\s+ON/);
    const ring = w.find('[data-test="setpoint-ring"]');
    await ring.trigger('keydown', { key: 'Enter' });
    await ring.trigger('keydown', { key: ' ' });
    expect(w.emitted('update-value')).toEqual([[false], [true]]);
    w.unmount();
  });

  test('число на телефоне: кнопки −/+ с шагом и границей, нажатие на круг ничего не меняет', async () => {
    const w = make({ setPoint: 21.5, actualValue: 20.1, unit: '°C', limLow: 8, limHigh: 22, limStep: 0.5, mobile: true });
    expect(w.findAll('.setpoint-btn')).toHaveLength(2);
    expect(w.find('[data-test="setpoint-hint"]').exists()).toBe(false);
    expect(w.find('[data-test="setpoint-ring"]').attributes('role')).toBeUndefined();
    await w.find('.setpoint-btn.plus').trigger('click');
    await w.find('.setpoint-btn.plus').trigger('click'); // граница 22 — второй раз не шлём
    await w.find('[data-test="setpoint-ring"]').trigger('click');
    await w.find('.setpoint-btn.minus').trigger('click');
    expect(w.emitted('update-value')).toEqual([[22], [21.5]]);
    expect(w.find('[data-test="setpoint-actual"]').text()).toMatch(/сейчас\s+20\.1\s*°C/);
    w.unmount();
  });

  test('шкала: дуга до уставки, отметка текущего, пределы, строка состояния, −/+ гаснут на границе', async () => {
    const w = make({ setPoint: 21, actualValue: 20, unit: '°C', limLow: 16, limHigh: 22, limStep: 0.5, mobile: true });
    const full = Number(w.find('.setpoint-arc-track').attributes('stroke-dasharray').split(' ')[0]);
    const part = () => Number(w.find('.setpoint-arc-value').attributes('stroke-dasharray').split(' ')[0]);
    expect(part()).toBeCloseTo(full * 5 / 6, 0); // (21 − 16) / (22 − 16)
    expect(w.find('[data-test="setpoint-actual-mark"]').exists()).toBe(true);
    expect(w.find('.setpoint-dial-limit.is-low').text()).toBe('16°');
    expect(w.find('.setpoint-dial-limit.is-high').text()).toBe('22°');
    expect(w.find('[data-test="setpoint-status"]').text()).toBe('Нагрев до уставки');
    await w.find('.setpoint-btn.plus').trigger('click');
    await w.find('.setpoint-btn.plus').trigger('click');
    expect(part()).toBeCloseTo(full, 0);
    expect(w.find('.setpoint-btn.plus').attributes('disabled')).toBeDefined();
    expect(w.find('.setpoint-btn.minus').attributes('disabled')).toBeUndefined();
    await w.setProps({ actualValue: 22 });
    expect(w.find('[data-test="setpoint-status"]').text()).toBe('Уставка достигнута');
    w.unmount();
  });

  test('шкала: не температура — «выше/ниже текущего»; реле — без отметки, пределов и строки состояния', async () => {
    const h = make({ setPoint: 40, actualValue: 55, unit: '%', limLow: 20, limHigh: 80, limStep: 1 });
    expect(h.find('[data-test="setpoint-status"]').text()).toBe('Уставка ниже текущего');
    expect(h.find('.setpoint-dial-limit.is-low').text()).toBe('20');
    h.unmount();
    const r = make({ setPoint: 'OFF', actualValue: 'ON' });
    expect(r.find('[data-test="setpoint-actual-mark"]').exists()).toBe(false);
    expect(r.find('.setpoint-dial-limit').exists()).toBe(false);
    expect(r.find('[data-test="setpoint-status"]').exists()).toBe(false);
    expect(Number(r.find('.setpoint-arc-value').attributes('stroke-dasharray').split(' ')[0])).toBe(0);
    await r.find('[data-test="setpoint-ring"]').trigger('click');
    expect(r.find('[data-test="setpoint-ring"]').classes()).toContain('is-on');
    r.unmount();
  });

  test('прокрутка страницы: отключена, пока экран открыт; два экрана — снимается после закрытия последнего', async () => {
    const locked = () => document.documentElement.classList.contains('is-scroll-locked');
    const a = make({ setPoint: 20 });
    expect(locked()).toBe(true);
    await a.setProps({ visible: false });
    expect(locked()).toBe(false);
    await a.setProps({ visible: true });
    const b = make({ setPoint: 'ON' });
    a.unmount();
    expect(locked()).toBe(true);
    b.unmount();
    expect(locked()).toBe(false);
  });

  test('Esc закрывает', async () => {
    const w = make({ setPoint: 20 });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(w.emitted('close')).toHaveLength(1);
    w.unmount();
  });
});
