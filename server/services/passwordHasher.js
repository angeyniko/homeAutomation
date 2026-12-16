// passwordHasher.js — хеширование и проверка паролей (bcryptjs) в отдельных потоках.
//
// bcryptjs написан на чистом JS: одна проверка пароля занимает основной поток на
// 100–300 мс (на OrangePi — дольше), и на это время сервер перестаёт отвечать всем
// клиентам и NodeRED. Здесь работа выполняется в небольшом пуле worker_threads.
//
// PASSWORD_WORKERS — число потоков: по умолчанию 1–2 (ядер − 1, не больше 2),
// 0 — считать в основном потоке, как раньше.
// Простаивающие потоки не держат процесс (unref), поэтому скрипты завершаются сами.
'use strict';

const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const bcrypt = require('bcryptjs');
const logger = require('./logger.js');

const WORKER_FILE = path.join(__dirname, 'passwordWorker.js');
const MAX_QUEUE = 100;          // больше — значит, перебор паролей: отказываем сразу
const MAX_CRASHES = 3;          // подряд упавших потоков → дальше в основном потоке

function defaultSize() {
  const env = process.env.PASSWORD_WORKERS;
  if (env !== undefined && env !== '') {
    const n = Number(env);
    if (Number.isInteger(n) && n >= 0) return Math.min(n, 4);
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(2, cpus - 1));
}

const size = defaultSize();
const slots = [];               // { worker, job }
const queue = [];
let seq = 0;
let crashes = 0;
let inProcess = size === 0;

function direct(op, args) {
  return op === 'hash' ? bcrypt.hash(args[0], args[1]) : bcrypt.compare(args[0], args[1]);
}

function busyError() {
  const e = new Error('Слишком много одновременных проверок пароля');
  e.code = 'PASSWORD_BUSY';
  return e;
}

function switchToInProcess(reason) {
  inProcess = true;
  logger.logErrorMessage(`[passwordHasher] - потоки недоступны (${reason}), пароли проверяются в основном потоке`);
  while (queue.length) {
    const job = queue.shift();
    direct(job.op, job.args).then(job.resolve, job.reject);
  }
}

function spawn() {
  const worker = new Worker(WORKER_FILE);
  const slot = { worker, job: null, lastError: null };
  worker.unref();
  worker.on('message', ({ id, ok, result, error }) => {
    const job = slot.job;
    if (!job || job.id !== id) return;
    slot.job = null;
    worker.unref();
    crashes = 0;
    if (ok) job.resolve(result);
    else job.reject(new Error(error));
    pump();
  });
  worker.on('error', (e) => { slot.lastError = e; });
  worker.on('exit', (code) => {
    const i = slots.indexOf(slot);
    if (i !== -1) slots.splice(i, 1);
    if (slot.closing) return;
    logger.logErrorMessage(`[passwordHasher] - поток завершился (код ${code})${slot.lastError ? `: ${slot.lastError.message}` : ''}`);
    if (slot.job) {
      slot.job.reject(slot.lastError || new Error(`поток проверки пароля завершился (код ${code})`));
      slot.job = null;
    }
    if (++crashes >= MAX_CRASHES) switchToInProcess(`${crashes} падения подряд`);
    else pump();
  });
  slots.push(slot);
  return slot;
}

function pump() {
  while (queue.length && !inProcess) {
    let slot = slots.find((s) => !s.job);
    if (!slot && slots.length < size) {
      try {
        slot = spawn();
      } catch (e) {
        switchToInProcess(e.message);
        return;
      }
    }
    if (!slot) return;
    const job = queue.shift();
    slot.job = job;
    slot.worker.ref();
    slot.worker.postMessage({ id: job.id, op: job.op, args: job.args });
  }
}

function run(op, args) {
  if (inProcess) return direct(op, args);
  if (queue.length >= MAX_QUEUE) return Promise.reject(busyError());
  return new Promise((resolve, reject) => {
    queue.push({ id: ++seq, op, args, resolve, reject });
    pump();
  });
}

const hash = (password, rounds) => run('hash', [String(password), rounds]);
const compare = (password, hashed) => run('compare', [String(password), hashed]);

// Для тестов и остановки сервера
async function close() {
  queue.splice(0).forEach((job) => job.reject(new Error('passwordHasher закрыт')));
  await Promise.all(slots.splice(0).map((s) => {
    s.closing = true;
    if (s.job) s.job.reject(new Error('passwordHasher закрыт'));
    return s.worker.terminate();
  }));
}

function getStats() {
  return { size, mode: inProcess ? 'main' : 'workers', threads: slots.length, busy: slots.filter((s) => s.job).length, queued: queue.length };
}

module.exports = { hash, compare, close, getStats, MAX_QUEUE };
