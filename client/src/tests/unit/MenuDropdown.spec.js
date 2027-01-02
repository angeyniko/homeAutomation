import { mount } from '@vue/test-utils';
import MenuDropdown from '@/components/MenuDropdown.vue';

const items = [
  { label: 'Сообщения', action: 'messages', badge: 3 },
  { label: 'Своё', action: 'custom' },
  { divider: true },
  { label: 'Выйти', action: 'logout', danger: true },
];

function mk(props = {}) {
  return mount(MenuDropdown, {
    props: { visibleDropdown: true, items, ...props },
    global: { stubs: { teleport: true } },
  });
}

describe('MenuDropdown', () => {
  it('рисует пункты с иконкой, значком и разделителем', () => {
    const w = mk();
    const rows = w.findAll('[data-test="menu-item"]');
    expect(rows.map(r => r.find('.menu-dropdown-label').text())).toEqual(['Сообщения', 'Своё', 'Выйти']);
    expect(rows[0].find('svg.menu-dropdown-icon').exists()).toBe(true);
    expect(rows[1].find('svg').exists()).toBe(false);           // нет иконки — пустое место под неё
    expect(rows[1].find('.menu-dropdown-icon').exists()).toBe(true);
    expect(w.find('[data-test="menu-badge"]').text()).toBe('3');
    expect(rows[2].classes()).toContain('is-danger');
    expect(w.findAll('.menu-dropdown-divider')).toHaveLength(1);
  });

  it('выбор пункта — select и close', async () => {
    const w = mk();
    await w.findAll('[data-test="menu-item"]')[2].trigger('click');
    expect(w.emitted('select')[0][0].action).toBe('logout');
    expect(w.emitted('close')).toBeTruthy();
  });

  it('скрыто — ничего не рисует', () => {
    const w = mk({ visibleDropdown: false });
    expect(w.find('.menu-dropdown').exists()).toBe(false);
  });
});
