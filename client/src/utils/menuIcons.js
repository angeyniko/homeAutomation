// utils/menuIcons.js
// Контурные иконки пунктов меню (☰ на главном экране): viewBox 0 0 24 24, линия — currentColor.
// Ключ — action пункта; у пункта можно задать свой ключ полем icon.
const MENU_ICONS = {
  messages:   ['M4 5h16v11H8l-4 4z'],
  profile:    ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M4 20c1.5-3.5 4.5-5 8-5s6.5 1.5 8 5'],
  statistics: ['M4 20h16', 'M7 16v-5', 'M12 16V6', 'M17 16v-8'],
  scenarios:  ['M6 4l12 8-12 8z'],
  regulators: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M16 5v4', 'M8 15v4'],
  devices:    ['M5 5h14v10H5z', 'M9 19h6', 'M12 15v4'],
  users:      ['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M2.5 20c1-3 3.5-4.5 6.5-4.5s5.5 1.5 6.5 4.5',
               'M16 4.5a3.5 3.5 0 0 1 0 6.5', 'M18 15.5c1.8.6 3 2.1 3.5 4.5'],
  telegram:   ['M21 4L3 11l6 2.5L19 7l-8 8 6 5z'],
  settings:   ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
               'M12 2v3', 'M12 19v3', 'M2 12h3', 'M19 12h3',
               'M4.9 4.9l2.1 2.1', 'M17 17l2.1 2.1', 'M4.9 19.1L7 17', 'M17 7l2.1-2.1'],
  logout:     ['M10 4H5v16h5', 'M14 8l4 4-4 4', 'M18 12H9'],
};

export function menuIcon(item) {
  return MENU_ICONS[item?.icon || item?.action] || null;
}

export default MENU_ICONS;
