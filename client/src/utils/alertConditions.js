// utils/alertConditions.js
// Условия, когда оповещение действует: интервалы времени суток, периоды календаря и режимы работы.
// Общие для уведомлений параметров (NotificationScreen) и камер при движении (CameraAlertScreen);
// разметка — components/AlertConditions.vue, проверка на сервере — notificationRules.js.
import { MODES, modeTitle, partnersOf } from './modes';

export const WEEK_DAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
export const PERIOD_TITLES = { dates: 'Даты', monthDays: 'Числа месяца', weekDays: 'Дни недели' };

// Сегодня по Москве, YYYY-MM-DD
export const today = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);

export const clone = (x) => JSON.parse(JSON.stringify(x));

// Выбор режима снимает его пару: «Охрана» и «Все дома» вместе — оповещение никогда не сработает
export function toggleMode(list, id) {
  if (list.includes(id)) return list.filter((x) => x !== id);
  const off = partnersOf(id);
  return MODES.map((m) => m.id).filter((x) => x === id || (list.includes(x) && !off.includes(x)));
}

export function modesHint(sel = []) {
  if (!sel.length) return 'Не выбраны — в любом режиме.';
  const names = sel.map((id) => `«${modeTitle(id)}»`).join(' и ');
  return `Только когда ${sel.length > 1 ? 'включены' : 'включён'} ${names}. «Все дома» и «Охрана», «Эко» и «Норма» вместе не выбираются.`;
}

// Текст ошибки или '' — условия заполнены верно
export function validateConditions({ intervals = [], periods = [] } = {}) {
  if (intervals.some((iv) => !iv.from || !iv.to)) return 'Заполните время начала и окончания интервалов';
  for (const p of periods) {
    if (p.type === 'dates' && (!p.from || !p.to)) return 'Заполните даты периода';
    if (p.type === 'dates' && p.from > p.to) return `Период ${p.from} — ${p.to}: дата начала позже окончания`;
    if (p.type !== 'dates' && p.days.length === 0) return `${PERIOD_TITLES[p.type]}: выберите хотя бы один день`;
  }
  return '';
}
