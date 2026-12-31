// src/utils/scrollLock.js
// Полноэкранные панели (SetpointScreen, NotificationScreen) лежат поверх страницы (position: fixed),
// но не закрывают полосу прокрутки самой страницы и не мешают ей прокручиваться под ними.
// Пока открыта хотя бы одна панель, на <html> висит класс .is-scroll-locked (overflow: hidden,
// mainStyle.css) — полосы нет, панель закрывает окно целиком. Владельцы считаются отдельно:
// закрытие одной панели не снимает блокировку, пока открыта другая; повторный вызов не накапливается.

const owners = new Set();
const CLASS = 'is-scroll-locked';

function apply() {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle(CLASS, owners.size > 0);
}

export function lockScroll(owner) {
  owners.add(owner);
  apply();
}

export function unlockScroll(owner) {
  owners.delete(owner);
  apply();
}

export function setScrollLock(owner, locked) {
  if (locked) lockScroll(owner);
  else unlockScroll(owner);
}
