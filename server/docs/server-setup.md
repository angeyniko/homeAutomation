# Настройка сервера: события камеры → клип → Telegram

Цепочка: камера шлёт POST → Express проверяет токен и тип события → ffmpeg пишет клип из RTSP → бот отправляет подписчикам → файл удаляется. Саботаж: только текстовое оповещение.

## 1. Файлы

Новый файл: `services/motionClipService.js` (готовый, лежит рядом).

### `classes/telegramBot.js` — добавить рядом с `sendPhoto`

```js
  // Видео из памяти (Buffer MP4). Воспроизведение в чате требует H.264.
  sendVideo(chatId, video, { caption = '', filename = 'clip.mp4', ...extra } = {}) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) {
      form.append('caption', String(caption).slice(0, 1024));
      form.append('parse_mode', 'HTML');
    }
    form.append('supports_streaming', 'true');
    for (const [k, v] of Object.entries(extra)) form.append(k, String(v));
    form.append('video', new Blob([video], { type: 'video/mp4' }), filename);
    return this.call('sendVideo', form, { timeoutMs: 120000 });
  }
```

### `services/telegramService.js` — добавить рядом с `sendPhotosToUsers` и вписать в `return`

```js
  async function sendVideoToUsers(users, video, { caption = '', filename = 'clip.mp4' } = {}) {
    let sent = 0;
    for (const user of uniqueChats(users)) {
      if (await deliver(user, (chatId) => bot.sendVideo(chatId, video, { caption, filename }))) sent++;
      await sleep(40);
    }
    return sent;
  }
  // в return: ..., sendPhotosToUsers, sendVideoToUsers, sendNotificationEvent, ...
```

### `serverapp.js` — четыре правки

```js
// 1) к остальным require
const motionClipService = require('./services/motionClipService.js');

// 2) между cors() и express.json() (ДО JSON-парсера)
app.use(cors());
app.use('/camera-events', motionClipService.router());
app.use(express.json());

// 3) внутри существующего блока if (VIDEO_ENABLED) { ... }
  videoHub.watch();
  motionClipService.init();   // новая строка

// 4) в handleShutdown, после await videoHub.stop();
await motionClipService.stop();
```

## 2. `conf.env`

Обязательно:

```
VIDEO_ENABLED=true
CAMERA_EVENT_TOKEN=<openssl rand -hex 16>
TELEGRAM_ENABLED=true
TELEGRAM_BOT_TOKEN=<токен от @BotFather>
TELEGRAM_REGISTRATION_CODE=<код регистрации в боте>
```

По умолчанию (менять по необходимости):

```
CAMERA_EVENT_TYPES=vmd,fielddetection,linedetection   # события для клипа; * — любые
CAMERA_TAMPER_TYPES=shelteralarm,tamperdetection      # саботаж; пусто — выключено
CAMERA_TAMPER_COOLDOWN_SEC=300
CLIP_SECONDS=10                  # 3–60
CLIP_COOLDOWN_SEC=60
CLIP_MAX_PARALLEL=2
CLIP_TRANSCODE=false             # true, если камера отдаёт H.265
CLIP_TMP_DIR=./tmp/motion-clips  # не совпадает с VIDEO_TMP_DIR
CLIP_RTSP_TIMEOUT_SEC=10         # камера молчит N с — вместо клипа текст «видео получить не удалось»
CLIP_UPLOAD_MIN_KBIT=500         # худшая скорость отдачи, кбит/с; предел загрузки в Telegram = 120 с + размер / скорость
CLIP_INPUT_ARGS=                 # только если клип короче CLIP_SECONDS: -use_wallclock_as_timestamps 1 или -fflags +genpts
```

После правки `.env` перезапустите сервер.

Отладка цепочки «событие → клип → диск → Telegram»: `LOG_LEVEL=dev_video` пишет по каждому этапу строку `[VIDEO]` (только видеосервис). Как читать эти строки — [camera-setup.md](camera-setup.md), раздел 6.

## 3. `cameras.json` (`$DATA_DIR/cameras.json`)

```json
{
  "id": "cam01",
  "title": "Ворота",
  "source": "rtsp://admin:ПАРОЛЬ@192.168.1.64:554/Streaming/Channels/101",
  "dID": "poddy_base"
}
```

- `id` совпадает с `id` в URL на камере.
- Спецсимволы пароля кодируются (`@` → `%40`).
- `Channels/101` — основной поток, `Channels/102` — дополнительный.
- Файл перечитывается на лету, перезапуск не нужен.

## 4. Кто получает клипы

Чат привязан к учётной записи, оповещения не выключены (`/mute`), запись не отключена, `dID` и `permissionLevel` подходят камере. Подписчики выбираются в `defaultGetUsers` через `userStore.loadUsers()` — это моё допущение; если у `notificationService` есть готовый выбор получателей, передайте его через `createMotionClipService({ getUsers })`.

## 5. Проверка без камеры

Если в `cameras.json` есть муляж (`"source": "test"`):

```bash
curl -X POST http://localhost:3010/camera-events/ВАШ_ТОКЕН/cam01 \
  -d '<eventType>VMD</eventType><eventState>active</eventState>'
```

Через несколько секунд в Telegram придёт ролик. Для проверки саботажа отправьте `<eventType>shelteralarm</eventType>` — придёт текст.

## 6. Что учесть

- Клип начинается через 1–3 секунды после события (подключение к RTSP). Запись с предысторией потребует кольцевого буфера — отдельный модуль.
- Каждый клип открывает ещё одну RTSP-сессию (камера держит до 6).
- Токен идёт открытым текстом в URL: не выставляйте порт `3010` наружу, ограничьте `/camera-events` файрволом по IP камеры.
- Клипы на диске не хранятся: файл удаляется после отправки при любом исходе; остатки после аварии чистятся при старте.
