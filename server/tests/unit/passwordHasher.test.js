// passwordHasher: bcryptjs в worker_threads, основной поток не блокируется
const bcrypt = require('bcryptjs');

describe('passwordHasher', () => {
  let hasher;
  const saved = process.env.PASSWORD_WORKERS;

  beforeEach(() => {
    jest.resetModules();
    process.env.PASSWORD_WORKERS = '1';
    hasher = require('../../services/passwordHasher');
  });

  afterEach(async () => {
    await hasher.close();
    if (saved === undefined) delete process.env.PASSWORD_WORKERS;
    else process.env.PASSWORD_WORKERS = saved;
  });

  test('хеш из потока совместим с bcryptjs, проверка верного и неверного пароля', async () => {
    const h = await hasher.hash('Секрет-123', 4);
    expect(bcrypt.compareSync('Секрет-123', h)).toBe(true);
    await expect(hasher.compare('Секрет-123', h)).resolves.toBe(true);
    await expect(hasher.compare('другой', h)).resolves.toBe(false);
    // и наоборот: хеш, сделанный раньше в основном потоке, проверяется в потоке
    await expect(hasher.compare('старый', bcrypt.hashSync('старый', 4))).resolves.toBe(true);
    expect(hasher.getStats()).toMatchObject({ mode: 'workers', threads: 1 });
  });

  test('во время хеширования цикл событий не блокируется', async () => {
    let last = Date.now();
    let maxGap = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    }, 5);
    const started = Date.now();
    await hasher.hash('пароль', 12);
    const took = Date.now() - started;
    clearInterval(timer);
    expect(took).toBeGreaterThan(150);   // работа заметная…
    expect(maxGap).toBeLessThan(60);     // …но основной поток свободен
  });

  test('ошибка bcryptjs возвращается как отказ, поток продолжает работать', async () => {
    await expect(hasher.compare('x', undefined)).rejects.toThrow(/Illegal arguments/);
    await expect(hasher.compare('x', bcrypt.hashSync('x', 4))).resolves.toBe(true);
  });

  test('переполнение очереди → PASSWORD_BUSY, остальные выполняются', async () => {
    const jobs = [];
    for (let i = 0; i < hasher.MAX_QUEUE + 5; i++) jobs.push(hasher.hash(`p${i}`, 4).then(() => 'ok', (e) => e.code));
    const res = await Promise.all(jobs);
    expect(res.filter((r) => r === 'PASSWORD_BUSY').length).toBeGreaterThan(0);
    expect(res.filter((r) => r === 'ok').length).toBeGreaterThanOrEqual(hasher.MAX_QUEUE);
  });

  test('PASSWORD_WORKERS=0 — считается в основном потоке', async () => {
    await hasher.close();
    jest.resetModules();
    process.env.PASSWORD_WORKERS = '0';
    hasher = require('../../services/passwordHasher');
    expect(hasher.getStats().mode).toBe('main');
    await expect(hasher.compare('a', await hasher.hash('a', 4))).resolves.toBe(true);
  });
});
