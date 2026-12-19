// tools/cameraCheck.js: Digest-вход в ISAPI и разбор ответов камеры (фейковая камера на http-сервере).
'use strict';

const crypto = require('crypto');
const http = require('http');
const {
  parseArgs, parseSource, parseChallenge, digestAuthorization, createIsapiClient,
  checkHttpHosts, checkMotion, checkTrigger, checkSchedule, checkTime, checkStream, runChecks, formatResults,
} = require('../../tools/cameraCheck');

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const GRID_EMPTY = '000000'.repeat(18);
const GRID_FULL = 'fffffc'.repeat(18);

const XML = {
  '/ISAPI/Event/notification/httpHosts': `<HttpHostNotificationList><HttpHostNotification><id>1</id>
    <url>/camera-events/secret-token-1234/cam01</url><protocolType>HTTP</protocolType><addressingFormatType>ipaddress</addressingFormatType>
    <ipAddress>192.168.1.10</ipAddress><portNo>3010</portNo></HttpHostNotification></HttpHostNotificationList>`,
  '/ISAPI/System/Video/inputs/channels/1/motionDetection': `<MotionDetection><enabled>true</enabled><MotionDetectionLayout>
    <sensitivityLevel>60</sensitivityLevel><layout><gridMap>${GRID_EMPTY}</gridMap></layout><targetType>human,vehicle</targetType>
    </MotionDetectionLayout><Grid><rowGranularity>18</rowGranularity><columnGranularity>22</columnGranularity></Grid></MotionDetection>`,
  '/ISAPI/Event/triggers/VMD-1': `<EventTrigger><id>VMD-1</id><EventTriggerNotificationList><EventTriggerNotification>
    <notificationMethod>center</notificationMethod></EventTriggerNotification></EventTriggerNotificationList></EventTrigger>`,
  '/ISAPI/Event/schedules/motionDetections/VMD_video1': `<Schedule><TimeBlockList>${['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
    .map((d) => `<TimeBlock><dayOfWeek>${d}</dayOfWeek><TimeRange><beginTime>00:00:00</beginTime><endTime>24:00:00</endTime></TimeRange></TimeBlock>`).join('')}</TimeBlockList></Schedule>`,
  '/ISAPI/System/time': '<Time><timeMode>manual</timeMode><localTime>1970-01-01T05:12:00+03:00</localTime><timeZone>CST-3:00:00</timeZone></Time>',
  '/ISAPI/Streaming/channels/101': '<StreamingChannel><Video><videoCodecType>H.264</videoCodecType><videoResolutionWidth>1920</videoResolutionWidth><videoResolutionHeight>1080</videoResolutionHeight></Video></StreamingChannel>',
};

// Фейковая камера: Digest (realm, nonce, qop=auth), проверяет ответ по паролю
function fakeCamera({ user = 'admin', password = 'Pa@ss:1', docs = XML } = {}) {
  const nonce = crypto.randomBytes(8).toString('hex');
  const seen = [];
  const server = http.createServer((req, res) => {
    const auth = parseChallenge(String(req.headers.authorization || '').replace(/^Digest/, 'Digest')) || {};
    seen.push({ url: req.url, auth: req.headers.authorization || '' });
    const ok = auth.username === user && auth.nonce === nonce &&
      auth.response === md5(`${md5(`${user}:cam:${password}`)}:${nonce}:${auth.nc}:${auth.cnonce}:auth:${md5(`GET:${auth.uri}`)}`);
    if (!ok) {
      res.writeHead(401, { 'WWW-Authenticate': `Digest qop="auth", realm="cam", nonce="${nonce}", stale="FALSE"` });
      return res.end();
    }
    if (!docs[req.url]) {
      res.writeHead(404, { 'Content-Type': 'application/xml' });
      return res.end('<ResponseStatus><statusCode>4</statusCode><subStatusCode>notSupport</subStatusCode></ResponseStatus>');
    }
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(docs[req.url]);
  });
  return { server, seen };
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

describe('cameraCheck', () => {
  test('аргументы и адрес камеры из source', () => {
    expect(parseArgs(['cam01', '--host', '10.0.0.5', '--http-port', '8080'])).toMatchObject({ cameraId: 'cam01', host: '10.0.0.5', httpPort: 8080 });
    expect(parseSource('rtsp://admin:Pa%40ss%3A1@192.168.1.64:554/Streaming/Channels/102'))
      .toEqual({ host: '192.168.1.64', user: 'admin', password: 'Pa@ss:1' });
    expect(parseSource('test')).toBeNull();
  });

  test('Digest: ответ по RFC 2617 (qop=auth)', () => {
    const ch = parseChallenge('Digest qop="auth", realm="cam", nonce="abc", opaque="o1"');
    expect(ch).toEqual({ qop: 'auth', realm: 'cam', nonce: 'abc', opaque: 'o1' });
    const h = digestAuthorization({ user: 'u', password: 'p', method: 'GET', uri: '/x', challenge: ch, nc: 1, cnonce: 'c' });
    const want = md5(`${md5('u:cam:p')}:abc:00000001:c:auth:${md5('GET:/x')}`);
    expect(h).toContain(`response="${want}"`);
    expect(h).toContain('nc=00000001');
    expect(h).toContain('opaque="o1"');
  });

  test('фейковая камера: вход по Digest, проверки, пароль и токен в вывод не попадают', async () => {
    const { server, seen } = fakeCamera();
    const port = await listen(server);
    try {
      const get = createIsapiClient({ host: '127.0.0.1', port, user: 'admin', password: 'Pa@ss:1' });
      const results = await runChecks({
        get, cameraId: 'cam01', token: 'secret-token-1234', serverPort: 3010, addresses: ['127.0.0.1', '192.168.1.10'],
        now: () => Date.parse('2026-12-19T12:00:00+03:00'),
      });
      const text = formatResults(results);
      expect(text).toMatch(/✅ Сервер тревог .*192\.168\.1\.10:3010 \/camera-events\/se\*\*\*34\/cam01/);
      expect(text).toMatch(/✅ Детектор движения .*включён/);
      expect(text).toMatch(/❌ Область детектора .*ПУСТАЯ/);
      expect(text).toMatch(/✅ Чувствительность .*60, цели: human,vehicle/);
      expect(text).toMatch(/✅ «Уведомить центр наблюдения» .*включено/);
      expect(text).toMatch(/✅ Расписание детектора .*7 дн\. из 7, круглосуточно/);
      expect(text).toMatch(/❌ Часы камеры .*1970.*часы не выставлены/);
      expect(text).toMatch(/⚠️ +Синхронизация времени .*manual, пояс CST-3:00:00 \(Москва\) — включите NTP/);
      expect(text).toMatch(/✅ Основной поток \(101\) .*H\.264 1920×1080/);
      expect(text).not.toContain('Pa@ss');
      expect(text).not.toContain('secret-token-1234');
      // Первый запрос без входа → 401 → повтор с Digest; дальше nonce переиспользуется
      expect(seen[0].auth).toBe('');
      expect(seen.slice(1).every((s) => s.auth.startsWith('Digest '))).toBe(true);
      expect(seen).toHaveLength(Object.keys(XML).length + 1);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('неверный пароль — остановка с понятной причиной', async () => {
    const { server } = fakeCamera();
    const port = await listen(server);
    try {
      const get = createIsapiClient({ host: '127.0.0.1', port, user: 'admin', password: 'wrong' });
      const results = await runChecks({ get, cameraId: 'cam01', token: 't', serverPort: 3010, addresses: [] });
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ level: 'fail', text: expect.stringMatching(/неверный логин или пароль/) });
      expect(results[1]).toMatchObject({ title: 'Остановлено', fatal: true });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  test('сервер тревог: чужой IP, другой токен, порт, протокол, другая камера', () => {
    const xml = `<HttpHostNotification><url>/camera-events/other/cam02</url><protocolType>HTTPS</protocolType>
      <ipAddress>192.168.1.99</ipAddress><portNo>80</portNo></HttpHostNotification>`;
    const [r] = checkHttpHosts(xml, { cameraId: 'cam01', token: 'tok', serverPort: 3010, addresses: ['192.168.1.10'] });
    expect(r.level).toBe('fail');
    for (const part of ['IP 192.168.1.99 не совпадает', 'токен в URL не совпадает', 'в URL камера «cam02»', 'порт 80, а SERVER_PORT 3010', 'протокол HTTPS']) {
      expect(r.text).toContain(part);
    }
    expect(r.text).not.toContain('other');
    expect(checkHttpHosts('<HttpHostNotificationList/>', { addresses: [] })[0]).toMatchObject({ level: 'fail', text: expect.stringMatching(/не задан/) });
  });

  test('детектор, триггер, расписание, время, поток — по отдельности', () => {
    expect(checkMotion(`<enabled>true</enabled><gridMap>${GRID_FULL}</gridMap>`)[1]).toMatchObject({ level: 'ok', text: '396 из 396 клеток' });
    expect(checkMotion('<enabled>false</enabled>')[0].level).toBe('fail');
    expect(checkTrigger('<notificationMethod>email</notificationMethod>')[0]).toMatchObject({ level: 'fail', text: expect.stringMatching(/сейчас: email/) });
    expect(checkSchedule('<Schedule/>')[0].level).toBe('fail');
    const now = Date.parse('2026-12-19T12:00:00+03:00');
    expect(checkTime('<timeMode>NTP</timeMode><localTime>2026-12-19T12:00:10+03:00</localTime>', now).map((r) => r.level)).toEqual(['ok', 'ok']);
    expect(checkTime('<timeMode>NTP</timeMode><localTime>2026-12-19T12:10:00+03:00</localTime>', now)[0].level).toBe('fail');
    expect(checkStream('<videoCodecType>H.265</videoCodecType>')[0]).toMatchObject({ level: 'warn', text: expect.stringMatching(/CLIP_TRANSCODE/) });
  });
});
