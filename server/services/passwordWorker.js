// passwordWorker.js — поток для bcryptjs (см. passwordHasher.js).
// Сообщение: { id, op: 'hash' | 'compare', args } → ответ { id, ok, result | error }.
'use strict';

const { parentPort } = require('worker_threads');
const bcrypt = require('bcryptjs');

parentPort.on('message', ({ id, op, args }) => {
  try {
    let result;
    if (op === 'hash') result = bcrypt.hashSync(args[0], args[1]);
    else if (op === 'compare') result = bcrypt.compareSync(args[0], args[1]);
    else throw new Error(`неизвестная операция ${op}`);
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: e.message });
  }
});
