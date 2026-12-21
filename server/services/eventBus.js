// services/eventBus.js
// Шина событий сервера для наблюдателей, которые не должны влиять на работу (статистика):
//   automation   { dID, t, id, ev, text, kind: scenario | regulator | object } — журнал автоматики
//   notification { dID, payload }                     — событие уведомления (ON / сброс)
//   modes        { dID, active, text, actor, source } — смена режимов работы
// Без подписчиков emit ничего не делает. Ошибка подписчика пишется в журнал и не доходит до источника.
'use strict';

const logger = require('./logger.js');

const handlers = new Map(); // topic → Set(fn)

function on(topic, fn) {
  if (!handlers.has(topic)) handlers.set(topic, new Set());
  handlers.get(topic).add(fn);
  return () => handlers.get(topic)?.delete(fn);
}

function emit(topic, data) {
  const set = handlers.get(topic);
  if (!set || set.size === 0) return;
  for (const fn of set) {
    try {
      fn(data);
    } catch (e) {
      logger.logErrorMessage(`[eventBus] - ${topic}: ${e.message}`);
    }
  }
}

function clear() {
  handlers.clear();
}

module.exports = { on, emit, clear };
