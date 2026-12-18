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

  test('Esc закрывает', async () => {
    const w = make({ setPoint: 20 });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(w.emitted('close')).toHaveLength(1);
    w.unmount();
  });
});
