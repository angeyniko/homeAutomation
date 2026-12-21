// services/statisticsStore.js
// Хранилище статистики: один файл SQLite на объект — <STATISTICS_DIR>/<dID>.sqlite (node:sqlite,
// встроен в Node ≥ 22.13). Подробно — docs/statistics.md.
//
//   series      серии: ключ точки (sensors|комната|параметр) или регулятора (reg|id|measured…)
//   samples     сырые значения (series_id, ts в секундах) — хранятся STATISTICS_RAW_DAYS
//   rollup_5m   свёртки по 5 минут: min, max, sum, count, last — STATISTICS_5M_DAYS
//   rollup_1h   свёртки по часу — STATISTICS_1H_DAYS
//   events      события (уведомления, сценарии, регуляторы, режимы, команды, связь) — STATISTICS_EVENTS_DAYS
//
// Пишет statisticsService пачкой раз в STATISTICS_FLUSH_SEC (одна транзакция: значения и свёртки
// вместе). Чтение выбирает разрешение по длине периода и прореживает до points точек.
'use strict';

const fs = require('fs');
const path = require('path');

const ROLLUPS = [
  { table: 'rollup_5m', step: 300 },
  { table: 'rollup_1h', step: 3600 },
];
const RESOLUTIONS = { raw: 'samples', '5m': 'rollup_5m', '1h': 'rollup_1h' };
const DAY = 86400;
const MAX_POINTS = 5000;
const MAX_EVENTS = 2000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS series (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'param',
    title TEXT, unit TEXT, created INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS samples (
    series_id INTEGER NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
    PRIMARY KEY (series_id, ts)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS rollup_5m (
    series_id INTEGER NOT NULL, ts INTEGER NOT NULL, min REAL, max REAL, sum REAL, count INTEGER,
    last REAL, last_ts INTEGER, PRIMARY KEY (series_id, ts)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS rollup_1h (
    series_id INTEGER NOT NULL, ts INTEGER NOT NULL, min REAL, max REAL, sum REAL, count INTEGER,
    last REAL, last_ts INTEGER, PRIMARY KEY (series_id, ts)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL, source TEXT, ref TEXT,
    title TEXT, value TEXT, text TEXT
  );
  CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
  CREATE INDEX IF NOT EXISTS events_type_ts ON events (type, ts);
`;

const DID_FILE_RE = /^([A-Za-z0-9_-]{1,64})\.sqlite$/;

function storeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// Разрешение по периоду: сутки — сырые значения, до двух недель — 5 минут, дальше — час.
// Сырые старше rawDays уже удалены — тогда 5 минут; 5-минутные старше m5Days — час.
function pickResolution(from, to, nowSec, { rawDays, m5Days }) {
  const span = to - from;
  if (span <= 2 * DAY && from >= nowSec - rawDays * DAY) return 'raw';
  if (span <= 31 * DAY && from >= nowSec - m5Days * DAY) return '5m';
  return '1h';
}

function createStatisticsStore({ dir, sqlite = () => require('node:sqlite') } = {}) {
  if (!dir) throw storeError('NO_DIR', 'Не задан каталог статистики');
  fs.mkdirSync(dir, { recursive: true });
  const dbs = new Map(); // dID → { db, st, seriesIds }

  function fileOf(dID) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(dID))) throw storeError('BAD_DID', 'Недопустимый dID');
    return path.join(dir, `${dID}.sqlite`);
  }

  function open(dID) {
    if (dbs.has(dID)) return dbs.get(dID);
    const { DatabaseSync } = sqlite();
    const db = new DatabaseSync(fileOf(dID));
    // auto_vacuum ставится до создания таблиц: место удалённых строк возвращается файлу
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(SCHEMA);
    const rollupSql = (table) => `
      INSERT INTO ${table} (series_id, ts, min, max, sum, count, last, last_ts) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT (series_id, ts) DO UPDATE SET
        min = MIN(min, excluded.min), max = MAX(max, excluded.max), sum = sum + excluded.sum,
        count = count + 1,
        last = CASE WHEN excluded.last_ts >= last_ts THEN excluded.last ELSE last END,
        last_ts = MAX(last_ts, excluded.last_ts)`;
    const st = {
      seriesGet: db.prepare('SELECT id, key, kind, title, unit FROM series WHERE key = ?'),
      seriesAdd: db.prepare('INSERT INTO series (key, kind, title, unit, created) VALUES (?, ?, ?, ?, ?)'),
      seriesMeta: db.prepare('UPDATE series SET title = ?, unit = ? WHERE id = ?'),
      sampleHas: db.prepare('SELECT value FROM samples WHERE series_id = ? AND ts = ?'),
      sampleAdd: db.prepare('INSERT OR REPLACE INTO samples (series_id, ts, value) VALUES (?, ?, ?)'),
      rollup_5m: db.prepare(rollupSql('rollup_5m')),
      rollup_1h: db.prepare(rollupSql('rollup_1h')),
      eventAdd: db.prepare('INSERT INTO events (ts, type, source, ref, title, value, text) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    };
    const entry = { db, st, seriesIds: new Map() };
    dbs.set(dID, entry);
    return entry;
  }

  function seriesId(e, key, meta = {}, nowSec) {
    if (e.seriesIds.has(key)) return e.seriesIds.get(key);
    let row = e.st.seriesGet.get(key);
    if (!row) {
      e.st.seriesAdd.run(key, meta.kind || 'param', meta.title || null, meta.unit || null, nowSec);
      row = e.st.seriesGet.get(key);
    }
    e.seriesIds.set(key, row.id);
    return row.id;
  }

  // samples: [[key, ts, value]]; events: [{ ts, type, source, ref, title, value, text }];
  // meta: { key: { kind, title, unit } } — описание новых серий (и обновление названий)
  function write(dID, { samples = [], events = [], meta = {} } = {}, nowSec = Math.floor(Date.now() / 1000)) {
    if (!samples.length && !events.length && !Object.keys(meta).length) return { samples: 0, events: 0 };
    const e = open(dID);
    e.db.exec('BEGIN');
    try {
      for (const [key, m] of Object.entries(meta)) {
        const id = seriesId(e, key, m, nowSec);
        if (m.title || m.unit) e.st.seriesMeta.run(m.title || null, m.unit || null, id);
      }
      let n = 0;
      for (const [key, ts, value] of samples) {
        if (!Number.isFinite(value) || !Number.isInteger(ts)) continue;
        const id = seriesId(e, key, meta[key], nowSec);
        // Повтор той же секунды заменяет значение; в свёртки идёт один раз
        const had = e.st.sampleHas.get(id, ts);
        e.st.sampleAdd.run(id, ts, value);
        if (!had) {
          for (const { table, step } of ROLLUPS) {
            e.st[table].run(id, ts - (ts % step), value, value, value, value, ts);
          }
        }
        n++;
      }
      for (const ev of events) {
        e.st.eventAdd.run(
          ev.ts, String(ev.type), ev.source ?? null, ev.ref ?? null,
          ev.title == null ? null : String(ev.title).slice(0, 200),
          ev.value == null ? null : String(ev.value).slice(0, 100),
          ev.text == null ? null : String(ev.text).slice(0, 1000),
        );
      }
      e.db.exec('COMMIT');
      return { samples: n, events: events.length };
    } catch (err) {
      try { e.db.exec('ROLLBACK'); } catch { /* уже откатилась */ }
      throw err;
    }
  }

  function exists(dID) {
    return dbs.has(dID) || fs.existsSync(fileOf(dID));
  }

  // { keys, from, to (секунды), points, resolution? } → { resolution, series: [{ key, title, unit, kind, points: [[ts, avg, min, max]] }] }
  function query(dID, { keys = [], from, to, points = 1000, resolution = null }, nowSec, retention) {
    const res = resolution && RESOLUTIONS[resolution] ? resolution : pickResolution(from, to, nowSec, retention);
    if (!exists(dID)) return { resolution: res, series: keys.map((key) => ({ key, title: null, unit: null, kind: null, points: [] })) };
    const e = open(dID);
    const n = Math.max(10, Math.min(MAX_POINTS, Number(points) || 1000));
    const step = Math.max(1, Math.ceil((to - from) / n));
    const table = RESOLUTIONS[res];
    const sql = res === 'raw'
      ? `SELECT MIN(ts) AS t, AVG(value) AS a, MIN(value) AS lo, MAX(value) AS hi, COUNT(*) AS c
           FROM samples WHERE series_id = ? AND ts >= ? AND ts <= ? GROUP BY CAST((ts - ?) / ? AS INTEGER) ORDER BY t`
      : `SELECT MIN(ts) AS t, SUM(sum) / SUM(count) AS a, MIN(min) AS lo, MAX(max) AS hi, SUM(count) AS c
           FROM ${table} WHERE series_id = ? AND ts >= ? AND ts <= ? GROUP BY CAST((ts - ?) / ? AS INTEGER) ORDER BY t`;
    const stmt = e.db.prepare(sql);
    const series = keys.map((key) => {
      const row = e.st.seriesGet.get(key);
      if (!row) return { key, title: null, unit: null, kind: null, points: [] };
      const rows = stmt.all(row.id, from, to, from, step);
      return {
        key, title: row.title, unit: row.unit, kind: row.kind,
        points: rows.map((r) => [r.t, round(r.a), round(r.lo), round(r.hi)]),
      };
    });
    return { resolution: res, step, series };
  }

  // { from, to, types?, refs?, limit } → [{ ts, type, source, ref, title, value, text }] (новые первыми)
  function events(dID, { from, to, types = null, refs = null, limit = 500 }) {
    if (!exists(dID)) return [];
    const e = open(dID);
    const where = ['ts >= ?', 'ts <= ?'];
    const args = [from, to];
    if (Array.isArray(types) && types.length) {
      where.push(`type IN (${types.map(() => '?').join(',')})`);
      args.push(...types.map(String));
    }
    if (Array.isArray(refs) && refs.length) {
      where.push(`ref IN (${refs.map(() => '?').join(',')})`);
      args.push(...refs.map(String));
    }
    const lim = Math.max(1, Math.min(MAX_EVENTS, Number(limit) || 500));
    return e.db.prepare(`SELECT ts, type, source, ref, title, value, text FROM events WHERE ${where.join(' AND ')} ORDER BY ts DESC, id DESC LIMIT ${lim}`)
      .all(...args);
  }

  function sizeOf(dID) {
    let size = 0;
    for (const suffix of ['', '-wal']) {
      try { size += fs.statSync(fileOf(dID) + suffix).size; } catch { /* нет файла */ }
    }
    return size;
  }

  function info(dID) {
    if (!exists(dID)) return { sizeBytes: 0, series: [], events: 0 };
    const e = open(dID);
    const series = e.db.prepare(`
      SELECT s.key, s.kind, s.title, s.unit, COUNT(x.ts) AS count, MIN(x.ts) AS first, MAX(x.ts) AS last
        FROM series s LEFT JOIN samples x ON x.series_id = s.id GROUP BY s.id ORDER BY s.key`).all();
    const ev = e.db.prepare('SELECT COUNT(*) AS n, MIN(ts) AS first FROM events').get();
    return { sizeBytes: sizeOf(dID), series, events: ev.n, eventsFirst: ev.first };
  }

  // Удаление старого по срокам хранения (дни; секунды — nowSec)
  function prune(dID, nowSec, { rawDays, m5Days, h1Days, eventsDays }) {
    const e = open(dID);
    const del = (table, days) => Number(e.db.prepare(`DELETE FROM ${table} WHERE ts < ?`).run(nowSec - days * DAY).changes);
    const r = {
      samples: del('samples', rawDays), rollup_5m: del('rollup_5m', m5Days),
      rollup_1h: del('rollup_1h', h1Days), events: del('events', eventsDays),
    };
    // Серии без данных (параметр удалён и всё истекло) — тоже
    e.db.exec(`DELETE FROM series WHERE id NOT IN (SELECT series_id FROM samples)
      AND id NOT IN (SELECT series_id FROM rollup_5m) AND id NOT IN (SELECT series_id FROM rollup_1h)`);
    e.seriesIds.clear();
    compact(e);
    return r;
  }

  function compact(e) {
    e.db.exec('PRAGMA incremental_vacuum');
    e.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  // Ограничение размера: удаляется самое старое — сначала сырые значения (по суткам), потом 5 минут,
  // потом события и часовые свёртки. Возвращает, сколько суток удалено.
  function trim(dID, maxBytes) {
    const e = open(dID);
    let removed = 0;
    const pageBytes = () => {
      const pc = e.db.prepare('PRAGMA page_count').get().page_count;
      const fl = e.db.prepare('PRAGMA freelist_count').get().freelist_count;
      const ps = e.db.prepare('PRAGMA page_size').get().page_size;
      return (pc - fl) * ps;
    };
    for (const table of ['samples', 'rollup_5m', 'events', 'rollup_1h']) {
      for (let guard = 0; guard < 4000 && pageBytes() > maxBytes; guard++) {
        const oldest = e.db.prepare(`SELECT MIN(ts) AS t FROM ${table}`).get().t;
        if (oldest === null || oldest === undefined) break;
        e.db.prepare(`DELETE FROM ${table} WHERE ts < ?`).run(oldest - (oldest % DAY) + DAY);
        removed++;
      }
    }
    if (removed) compact(e);
    return removed;
  }

  function listDIDs() {
    let files = [];
    try { files = fs.readdirSync(dir); } catch { /* нет каталога */ }
    return files.map((f) => DID_FILE_RE.exec(f)?.[1]).filter(Boolean);
  }

  function close(dID = null) {
    for (const [id, e] of dbs) {
      if (dID && id !== dID) continue;
      try { e.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* закрываем всё равно */ }
      e.db.close();
      dbs.delete(id);
    }
  }

  return { write, query, events, info, prune, trim, sizeOf, listDIDs, exists, close, fileOf };
}

function round(v) {
  return v === null || v === undefined ? null : Math.round(v * 1000) / 1000;
}

module.exports = { createStatisticsStore, pickResolution, RESOLUTIONS };
