// Поиск новых устройств: управление (вкладка «5. Поиск устройств»).
// Вход: команда сервера post/devicesScan { payload: { reqId, action: 'start' | 'stop', durationSec } }
//       или таймер (msg.topic 'tick').
// Пока идёт поиск, «MQTT вход» подписан ещё и на шаблоны поиска (NR_SCAN_TOPICS, по умолчанию «#»),
// а «Предобработка MQTT» отдаёт «Поиск: сбор» сообщения топиков, которых нет в devices.json.
// Поиск ничего не меняет в devices.json: результат уходит в приложение, устройство добавляет человек.
// Выход 1 → «MQTT вход» (подписки); выход 2 → «В сервер» (init/devicesScan — ход и результат).
// @include _common

const MIN_SEC = 10;
const MAX_SEC = 600;
const SEND_EVERY_MS = 3000;
const MAX_SEND_TOPICS = 200;
const now = Date.now();

function scanPatterns() {
  const list = String(env.get('NR_SCAN_TOPICS') || '#').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : ['#'];
}

function subscriptions() {
  const nr = global.get('nr');
  const topics = withScanTopics(nr && nr.topics);
  const out = [{ action: 'unsubscribe', topic: true }];
  if (topics.length) out.push({ action: 'subscribe', topic: topics });
  return out; // несколько сообщений на один выход
}

function report(scan) {
  const topics = Object.values(scan.topics)
    .sort((a, b) => b.count - a.count || (a.topic < b.topic ? -1 : 1))
    .slice(0, MAX_SEND_TOPICS);
  scan.dirty = false;
  scan.sentAt = now;
  return {
    payload: {
      type: 'init',
      request: 'devicesScan',
      payload: {
        reqId: scan.reqId,
        state: scan.state,
        startedAt: new Date(scan.startedAt).toISOString(),
        until: new Date(scan.until).toISOString(),
        durationSec: scan.durationSec,
        patterns: scan.patterns,
        messages: scan.messages,
        dropped: scan.dropped + Math.max(0, Object.keys(scan.topics).length - MAX_SEND_TOPICS),
        zigbee: scan.zigbee,
        topics,
      },
    },
  };
}

function finish(scan, state) {
  scan.state = state;
  scan.until = Math.min(scan.until, now);
  global.set('scanUntil', 0);
  global.set('scanTopics', []);
  node.status({ fill: 'grey', shape: 'dot', text: `${state === 'done' ? 'завершён' : 'остановлен'}: топиков ${Object.keys(scan.topics).length}, zigbee ${scan.zigbee ? scan.zigbee.devices.length : 0}` });
  return [subscriptions(), report(scan)];
}

const scan = flow.get('scan');

if (msg.topic === 'tick') {
  if (!scan || scan.state !== 'running') return null;
  if (now >= scan.until) return finish(scan, 'done');
  node.status({ fill: 'blue', shape: 'ring', text: `поиск: осталось ${Math.ceil((scan.until - now) / 1000)} с, топиков ${Object.keys(scan.topics).length}` });
  if (scan.dirty && now - scan.sentAt >= SEND_EVERY_MS) return [null, report(scan)];
  return null;
}

const m = msg.payload || {};
const p = m.payload || {};
if (p.action === 'stop') {
  if (scan && scan.state === 'running') return finish(scan, 'stopped');
  return [null, scan ? report(scan) : null];
}
if (p.action !== 'start') {
  node.warn(`поиск: неизвестное действие ${p.action}`);
  return null;
}

const nr = global.get('nr');
if (!nr) {
  node.warn('поиск: конфигурация устройств ещё не загружена');
  return null;
}
const durationSec = Math.max(MIN_SEC, Math.min(MAX_SEC, Math.round(Number(p.durationSec) || 60)));
const patterns = scanPatterns();
// Повторный старт во время поиска продлевает его и сохраняет найденное
const keep = scan && scan.state === 'running' ? scan : null;
const next = {
  reqId: p.reqId || null,
  state: 'running',
  startedAt: keep ? keep.startedAt : now,
  until: now + durationSec * 1000,
  durationSec,
  patterns,
  messages: keep ? keep.messages : 0,
  dropped: keep ? keep.dropped : 0,
  zigbee: keep ? keep.zigbee : null,
  topics: keep ? keep.topics : {},
  dirty: false,
  sentAt: now,
};
flow.set('scan', next);
global.set('scanUntil', next.until);
global.set('scanTopics', patterns);
node.status({ fill: 'blue', shape: 'ring', text: `поиск ${durationSec} с: ${patterns.join(', ')}` });
return [subscriptions(), report(next)];
