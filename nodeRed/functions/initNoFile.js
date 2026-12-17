// Файл не прочитан (узел catch на «Чтение devices.json» и «Чтение рабочей копии»).
// Нет devices.json → читаем рабочую копию; нет и её (первая установка) — только сообщение.
// @include _common
const src = msg.error && msg.error.source ? msg.error.source.name : '';
const reason = msg.error ? msg.error.message : 'файл не прочитан';
if (msg.fromLastGood || src === 'Чтение рабочей копии') {
  node.status({ fill: 'red', shape: 'ring', text: 'нет devices.json и рабочей копии' });
  node.warn(`Нет файла устройств ${devicesFilePath()} и рабочей копии — создайте devices.json (SETUP.md, шаг 2)`);
  return null;
}
if (global.get('nr')) {
  node.status({ fill: 'yellow', shape: 'ring', text: 'файл не прочитан — работает прежняя конфигурация' });
  node.warn(`devices.json не прочитан (${reason}) — работает прежняя конфигурация`);
  return null;
}
node.status({ fill: 'yellow', shape: 'ring', text: 'нет devices.json — читаю рабочую копию' });
return { filename: lastGoodFilePath(), fromLastGood: true, reason: `файл не прочитан: ${reason}` };
