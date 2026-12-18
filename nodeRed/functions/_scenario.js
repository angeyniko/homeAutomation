// ── Сценарии: разбор и вычисление условий (чистые функции, без контекста Node-RED) ──
// Сборщик вставляет файл в функцию по строке включения; тесты загружают его напрямую.
// Формат сценария — README.md, раздел «Сценарии». Логика трёхзначная: true / false / null
// (null — «неизвестно»: нет данных датчика). НЕ от неизвестного — неизвестно, поэтому
// молчащий датчик не включает «НЕ»-ветку.
const SCN = (() => {
  const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const NAME_RE = /^[^\s|]{1,64}$/;
  const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
  const DATE_RE = /^(\d{4}-)?(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
  const REQUESTS = ['sensors', 'system', 'setpoints'];
  const OPS = ['gt', 'gte', 'lt', 'lte', 'eq', 'ne', 'between', 'outside', 'stale'];
  const SEVERITIES = ['info', 'ok', 'warning', 'alarm'];
  // Режимы работы объекта (сервер: services/modeStore.js). Значение — точка mode|<id> (true/false):
  // её задаёт сервер (post/modes) или файл режимов; пока режимы неизвестны — условие «неизвестно»
  const MODES = ['home', 'guard', 'eco', 'normal'];
  const modeKey = (id) => `mode|${id}`;
  const LIMITS = { scenarios: 100, depth: 6, nodes: 50, actions: 20, items: 20, sec: 7 * 86400 };
  const DEFAULTS = { tzOffsetMin: 180, manualOverrideSec: 3600, maxCommandsPerMin: 6 };

  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const isLiteral = (v) => isNum(v) || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 64);
  const secOf = (v, name, errs, where) => {
    if (v === undefined || v === null) return 0;
    if (!isNum(v) || v < 0 || v > LIMITS.sec) {
      errs.push(`${where}: ${name} — число секунд 0..${LIMITS.sec}`);
      return 0;
    }
    return v;
  };
  const minutesOf = (s) => {
    const m = TIME_RE.exec(String(s));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };

  // Ссылка { room, item, request? } → ключ точки request|room|item.
  // Без request ищется среди точек devices.json (sensors, system, setpoints); не найдена,
  // но имя на «s» — виртуальная уставка приложения (значение приходит командами сервера).
  function resolveRef(ref, nr, errs, where, { writable = false } = {}) {
    if (!ref || typeof ref !== 'object' || !NAME_RE.test(String(ref.room || '')) || !NAME_RE.test(String(ref.item || ''))) {
      errs.push(`${where}: нужна точка { room, item }`);
      return null;
    }
    if (ref.request !== undefined && !REQUESTS.includes(ref.request)) {
      errs.push(`${where}: request — ${REQUESTS.join(', ')}`);
      return null;
    }
    const points = (nr && nr.points) || {};
    const keys = ref.request ? [`${ref.request}|${ref.room}|${ref.item}`] : REQUESTS.map((r) => `${r}|${ref.room}|${ref.item}`);
    const found = keys.find((k) => points[k]);
    if (writable) {
      const wk = found && points[found].set ? found : keys.find((k) => points[k] && points[k].set);
      if (!wk) errs.push(`${where}: в точку ${ref.room}/${ref.item} нельзя записать (нет в devices.json или нет set)`);
      return wk || null;
    }
    if (found) return found;
    if (ref.request) return keys[0];
    if (/^s/.test(ref.item)) return `setpoints|${ref.room}|${ref.item}`;
    errs.push(`${where}: точка ${ref.room}/${ref.item} не найдена в devices.json`);
    return null;
  }

  // ── Условия ─────────────────────────────────────────────────────────
  function compileCond(c, nr, errs, path, depth, counter, refs) {
    const where = `условие ${path}`;
    if (++counter.n > LIMITS.nodes) {
      if (counter.n === LIMITS.nodes + 1) errs.push(`условий больше ${LIMITS.nodes}`);
      return null;
    }
    if (depth > LIMITS.depth) {
      errs.push(`${where}: вложенность больше ${LIMITS.depth}`);
      return null;
    }
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      errs.push(`${where}: ожидается объект`);
      return null;
    }
    const node = { path, forSec: secOf(c.forSec, 'forSec', errs, where) };

    for (const k of ['all', 'any']) {
      if (c[k] === undefined) continue;
      if (!Array.isArray(c[k]) || !c[k].length || c[k].length > LIMITS.items) {
        errs.push(`${where}: ${k} — список из 1..${LIMITS.items} условий`);
        return null;
      }
      return { ...node, k, items: c[k].map((x, i) => compileCond(x, nr, errs, `${path}.${i + 1}`, depth + 1, counter, refs)) };
    }
    if (c.not !== undefined) {
      return { ...node, k: 'not', item: compileCond(c.not, nr, errs, `${path}.1`, depth + 1, counter, refs) };
    }
    if (c.time !== undefined) {
      const from = minutesOf(c.time && c.time.from);
      const to = minutesOf(c.time && c.time.to);
      if (from === null || to === null || from === to) {
        errs.push(`${where}: time { from, to } в формате ЧЧ:ММ, from ≠ to`);
        return null;
      }
      return { ...node, k: 'time', from, to };
    }
    if (c.days !== undefined) {
      const days = Array.isArray(c.days) ? c.days : [];
      if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
        errs.push(`${where}: days — дни недели 1..7 (1 — понедельник)`);
        return null;
      }
      return { ...node, k: 'days', days: [...new Set(days)] };
    }
    if (c.dates !== undefined) {
      const d = c.dates || {};
      const mf = DATE_RE.exec(String(d.from || ''));
      const mt = DATE_RE.exec(String(d.to || ''));
      if (!mf || !mt || Boolean(mf[1]) !== Boolean(mt[1])) {
        errs.push(`${where}: dates { from, to } — ГГГГ-ММ-ДД или ММ-ДД (каждый год), оба в одном формате`);
        return null;
      }
      const yearly = !mf[1];
      if (!yearly && d.from > d.to) {
        errs.push(`${where}: dates — начало позже окончания`);
        return null;
      }
      return { ...node, k: 'dates', from: d.from, to: d.to, yearly };
    }
    if (c.point !== undefined) {
      const key = resolveRef(c.point, nr, errs, where);
      if (!key) return null;
      refs.add(key);
      const op = c.op;
      if (!OPS.includes(op)) {
        errs.push(`${where}: op — ${OPS.join(', ')}`);
        return null;
      }
      if (op === 'stale') {
        if (!isNum(c.sec) || c.sec <= 0 || c.sec > LIMITS.sec) {
          errs.push(`${where}: stale — нужен sec (секунд без данных)`);
          return null;
        }
        return { ...node, k: 'stale', key, sec: c.sec };
      }
      const cmp = { ...node, k: 'cmp', key, op, hyst: 0 };
      if (c.valueFrom !== undefined) {
        cmp.refKey = resolveRef(c.valueFrom, nr, errs, `${where}, valueFrom`);
        if (!cmp.refKey) return null;
        refs.add(cmp.refKey);
        cmp.offset = isNum(c.valueFrom.offset) ? c.valueFrom.offset : 0;
      } else if (isLiteral(c.value)) {
        cmp.value = c.value;
      } else {
        errs.push(`${where}: нужен value (число, true/false, строка) или valueFrom`);
        return null;
      }
      if (op === 'between' || op === 'outside') {
        if (!isNum(c.value2) || cmp.refKey || !isNum(c.value) || c.value > c.value2) {
          errs.push(`${where}: ${op} — числа value ≤ value2`);
          return null;
        }
        cmp.value2 = c.value2;
      }
      if (c.hysteresis !== undefined) {
        if (!isNum(c.hysteresis) || c.hysteresis < 0 || !['gt', 'gte', 'lt', 'lte'].includes(op)) {
          errs.push(`${where}: hysteresis — число ≥ 0, только для gt, gte, lt, lte`);
          return null;
        }
        cmp.hyst = c.hysteresis;
      }
      return cmp;
    }
    if (c.mode !== undefined) {
      if (!MODES.includes(c.mode)) {
        errs.push(`${where}: mode — ${MODES.join(', ')}`);
        return null;
      }
      const key = modeKey(c.mode);
      refs.add(key);
      return { ...node, k: 'mode', key };
    }
    errs.push(`${where}: неизвестный вид (all, any, not, point, time, days, dates, mode)`);
    return null;
  }

  // ── Действия ────────────────────────────────────────────────────────
  function compileActions(list, nr, errs, name, targets) {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > LIMITS.actions) {
      errs.push(`${name}: список до ${LIMITS.actions} действий`);
      return [];
    }
    return list.map((a, i) => {
      const where = `${name}[${i + 1}]`;
      if (!a || typeof a !== 'object') {
        errs.push(`${where}: ожидается объект`);
        return null;
      }
      const delaySec = secOf(a.delaySec, 'delaySec', errs, where);
      if (a.set !== undefined) {
        const key = resolveRef(a.set, nr, errs, where, { writable: true });
        if (!key) return null;
        targets.add(key);
        const act = { k: 'set', key, delaySec };
        if (a.valueFrom !== undefined) {
          act.refKey = resolveRef(a.valueFrom, nr, errs, `${where}, valueFrom`);
          if (!act.refKey) return null;
          act.offset = isNum(a.valueFrom.offset) ? a.valueFrom.offset : 0;
        } else if (isLiteral(a.value)) {
          act.value = a.value;
        } else {
          errs.push(`${where}: нужен value или valueFrom`);
          return null;
        }
        return act;
      }
      if (a.notify !== undefined) {
        const text = String(a.notify || '').trim();
        if (!text || text.length > 1000) {
          errs.push(`${where}: notify — текст 1..1000 символов`);
          return null;
        }
        return {
          k: 'notify',
          text,
          severity: SEVERITIES.includes(a.severity) ? a.severity : 'info',
          level: [1, 2, 3].includes(a.level) ? a.level : 1,
          delaySec,
        };
      }
      errs.push(`${where}: неизвестное действие (set, notify)`);
      return null;
    });
  }

  // Один сценарий → { ok, sc, errors }. sc готов к вычислению.
  function compileScenario(id, raw, nr, settings) {
    const errs = [];
    if (!ID_RE.test(String(id))) errs.push('id — латиница, цифры, _ и -, до 64 символов');
    else if (String(id) in Object.prototype) errs.push('id — зарезервированное имя');
    if (!raw || typeof raw !== 'object') return { ok: false, errors: ['сценарий — объект'] };
    const o = raw.options || {};
    const refs = new Set();
    const targets = new Set();
    const sc = {
      id: String(id),
      title: String(raw.title || id).slice(0, 100),
      enabled: raw.enabled !== false,
      mode: raw.mode === 'test' ? 'test' : 'active',
      priority: Number.isInteger(raw.priority) && raw.priority >= 0 && raw.priority <= 100 ? raw.priority : 50,
      when: raw.when === undefined ? (errs.push('нет условия when'), null)
        : compileCond(raw.when, nr, errs, '1', 1, { n: 0 }, refs),
      then: compileActions(raw.then, nr, errs, 'then', targets),
      else: compileActions(raw.else, nr, errs, 'else', targets),
      opt: {
        onUnknown: o.onUnknown === 'else' ? 'else' : 'keep',
        onStart: o.onStart === 'skip' ? 'skip' : 'apply',
        minOnSec: secOf(o.minOnSec, 'minOnSec', errs, 'options'),
        minOffSec: secOf(o.minOffSec, 'minOffSec', errs, 'options'),
        repeatSec: secOf(o.repeatSec, 'repeatSec', errs, 'options'),
        overrideSec: o.manualOverrideSec === undefined ? settings.manualOverrideSec
          : secOf(o.manualOverrideSec, 'manualOverrideSec', errs, 'options'),
      },
    };
    if (sc.opt.repeatSec > 0 && sc.opt.repeatSec < 30) errs.push('options: repeatSec — 0 или не меньше 30');
    if (!sc.then.length && !sc.else.length) errs.push('нет действий (then / else)');
    if (raw.priority !== undefined && sc.priority !== raw.priority) errs.push('priority — целое 0..100');
    sc.refs = [...refs];
    sc.targets = [...targets];
    return errs.length ? { ok: false, errors: errs } : { ok: true, sc };
  }

  // Файл сценариев { settings, scenarios: { id: сценарий } } (или scenarios — массив с id)
  function compile(raw, nr) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const s = src.settings || {};
    const settings = {
      tzOffsetMin: Number.isInteger(s.tzOffsetMin) && Math.abs(s.tzOffsetMin) <= 840 ? s.tzOffsetMin : DEFAULTS.tzOffsetMin,
      manualOverrideSec: isNum(s.manualOverrideSec) && s.manualOverrideSec >= 0 && s.manualOverrideSec <= LIMITS.sec
        ? s.manualOverrideSec : DEFAULTS.manualOverrideSec,
      maxCommandsPerMin: Number.isInteger(s.maxCommandsPerMin) && s.maxCommandsPerMin >= 1 && s.maxCommandsPerMin <= 60
        ? s.maxCommandsPerMin : DEFAULTS.maxCommandsPerMin,
    };
    const entries = Array.isArray(src.scenarios)
      ? src.scenarios.map((x) => [x && x.id, x])
      : Object.entries(src.scenarios && typeof src.scenarios === 'object' ? src.scenarios : {});
    const list = [];
    const invalid = Object.create(null);
    const raws = Object.create(null);
    for (const [id, def] of entries.slice(0, LIMITS.scenarios)) {
      if (raws[id] !== undefined) {
        invalid[id] = ['повтор id'];
        continue;
      }
      raws[id] = JSON.stringify(def);
      const r = compileScenario(id, def, nr, settings);
      if (r.ok) list.push(r.sc);
      else invalid[id] = r.errors;
    }
    if (entries.length > LIMITS.scenarios) invalid['…'] = [`больше ${LIMITS.scenarios} сценариев — лишние пропущены`];
    // Порядок вычисления: старший приоритет первым (он занимает точки раньше)
    list.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    return { settings, list, invalid, raws };
  }

  // ── Вычисление ──────────────────────────────────────────────────────
  // Местное время: now + сдвиг пояса (без перехода на летнее время)
  function local(now, tzOffsetMin) {
    const d = new Date(now + tzOffsetMin * 60000);
    const iso = d.toISOString();
    return {
      minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
      weekday: d.getUTCDay() || 7,
      date: iso.slice(0, 10),
      monthDay: iso.slice(5, 10),
    };
  }

  function compare(op, a, b, b2) {
    if (typeof a === 'boolean' || typeof b === 'boolean') {
      if (typeof a === 'string' || typeof b === 'string') return null;
      a = Number(a);
      b = Number(b);
    }
    if (typeof a === 'string' || typeof b === 'string') {
      if (op === 'eq') return String(a) === String(b);
      if (op === 'ne') return String(a) !== String(b);
      return null;
    }
    if (!isNum(a) || !isNum(b)) return null;
    const eps = 1e-9;
    switch (op) {
      case 'gt': return a > b;
      case 'gte': return a > b - eps;
      case 'lt': return a < b;
      case 'lte': return a < b + eps;
      case 'eq': return Math.abs(a - b) < eps;
      case 'ne': return Math.abs(a - b) >= eps;
      case 'between': return a > b - eps && a < b2 + eps;
      case 'outside': return a < b || a > b2;
      default: return null;
    }
  }

  // ctx = { values: { key: { value, ts } }, now, tzOffsetMin, startedAt, mem: { path: {...} } }
  function evaluate(node, ctx) {
    if (!node) return null;
    const m = ctx.mem[node.path] = ctx.mem[node.path] || {};
    let r = evalRaw(node, ctx, m);
    if (node.forSec > 0) {
      if (r === true) {
        if (m.since === undefined || m.since === null) m.since = ctx.now;
        r = ctx.now - m.since >= node.forSec * 1000;
      } else {
        m.since = null;
      }
    }
    return r;
  }

  function evalRaw(node, ctx, m) {
    switch (node.k) {
      case 'all': {
        let unknown = false;
        let res = true;
        // Все ветви вычисляются всегда: у вложенных forSec и гистерезиса своя память
        for (const x of node.items) {
          const r = evaluate(x, ctx);
          if (r === false) res = false;
          else if (r === null) unknown = true;
        }
        return res === false ? false : (unknown ? null : true);
      }
      case 'any': {
        let unknown = false;
        let res = false;
        for (const x of node.items) {
          const r = evaluate(x, ctx);
          if (r === true) res = true;
          else if (r === null) unknown = true;
        }
        return res ? true : (unknown ? null : false);
      }
      case 'not': {
        const r = evaluate(node.item, ctx);
        return r === null ? null : !r;
      }
      case 'time': {
        const t = local(ctx.now, ctx.tzOffsetMin).minutes;
        return node.from < node.to ? (t >= node.from && t < node.to) : (t >= node.from || t < node.to);
      }
      case 'days':
        return node.days.includes(local(ctx.now, ctx.tzOffsetMin).weekday);
      case 'dates': {
        const l = local(ctx.now, ctx.tzOffsetMin);
        if (!node.yearly) return l.date >= node.from && l.date <= node.to;
        const d = l.monthDay;
        return node.from <= node.to ? (d >= node.from && d <= node.to) : (d >= node.from || d <= node.to);
      }
      case 'mode': {
        const v = ctx.values[node.key];
        return v ? v.value === true : null;
      }
      case 'stale': {
        const v = ctx.values[node.key];
        return ctx.now - (v ? v.ts : ctx.startedAt) > node.sec * 1000;
      }
      case 'cmp': {
        const v = ctx.values[node.key];
        if (!v || v.value === undefined || v.value === null) {
          m.prev = undefined;
          return null;
        }
        let target = node.value;
        if (node.refKey) {
          const rv = ctx.values[node.refKey];
          if (!rv || !isNum(Number(rv.value)) || typeof rv.value === 'string') {
            m.prev = undefined;
            return null;
          }
          target = Number(rv.value) + node.offset;
        }
        // Гистерезис: выполненное условие держится, пока значение не уйдёт за порог ± hysteresis
        if (node.hyst > 0 && m.prev === true && isNum(target)) {
          if (node.op === 'gt' || node.op === 'gte') target -= node.hyst;
          else target += node.hyst;
        }
        const r = compare(node.op, v.value, target, node.value2);
        m.prev = r === null ? undefined : r;
        return r;
      }
      default:
        return null;
    }
  }

  // Значение действия set: литерал или значение другой точки + offset; undefined — неизвестно
  function actionValue(act, values) {
    if (!act.refKey) return act.value;
    const rv = values[act.refKey];
    if (!rv || rv.value === undefined || rv.value === null) return undefined;
    if (typeof rv.value === 'number') return rv.value + act.offset;
    return act.offset ? undefined : rv.value;
  }

  // Режимы → значения точек mode|<id>: { key: true/false }; неизвестные id отбрасываются
  function modeValues(active) {
    const on = new Set(Array.isArray(active) ? active : []);
    const res = {};
    for (const id of MODES) res[modeKey(id)] = on.has(id);
    return res;
  }

  return { compile, compileScenario, evaluate, actionValue, local, modeValues, MODES, LIMITS, DEFAULTS };
})();
