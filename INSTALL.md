# Установка и настройка системы MyHome на объекте

Пошаговая инструкция: от чистой платы (OrangePi, мини-ПК, обычный ПК с Debian/Ubuntu/Armbian) до работающей
цепочки «устройство → MQTT → Node-RED → сервер → приложение» и обратно. Подробности по отдельным частям — в
документах, на которые даны ссылки; здесь — порядок действий и проверки после каждого шага.

## Содержание

0. [Как устроена система](#0-как-устроена-система)
1. [Подготовка системы](#1-подготовка-системы)
2. [Диск /serve](#2-диск-serve)
3. [Node.js](#3-nodejs)
4. [MQTT-брокер Mosquitto](#4-mqtt-брокер-mosquitto)
5. [Zigbee2MQTT](#5-zigbee2mqtt-если-есть-zigbee-устройства)
6. [Сервер MyHome](#6-сервер-myhome)
7. [Node-RED](#7-node-red)
8. [Приложение (клиент) и nginx](#8-приложение-клиент-и-nginx)
9. [Проверка всей цепочки](#9-проверка-всей-цепочки)
10. [Включение overlayroot](#10-включение-overlayroot)
11. [Обновление](#11-обновление)
12. [Резервные копии](#12-резервные-копии)
13. [Если что-то не работает](#13-если-что-то-не-работает)

---

## 0. Как устроена система

```
 Zigbee-датчики ─► Zigbee2MQTT ─┐
 Tasmota/Shelly/ESP ────────────┼─► Mosquitto (MQTT, 1883) ◄─► Node-RED (1880) ──ws 9200──► Сервер MyHome
                                │                                 devices.json            │  conf.env, .configData
                                                                                         │
 Браузер / телефон ──https──► nginx (/app/ — приложение) ──wss──────────────────────────► 9202 (WS приложения)
```

| Компонент | Что делает | Где живёт | Сервис systemd |
|---|---|---|---|
| Mosquitto | MQTT-брокер: устройства, Zigbee2MQTT и Node-RED обмениваются через него | пакет ОС; данные — `/serve/mosquitto` | `mosquitto` |
| Zigbee2MQTT | Zigbee-адаптер ↔ MQTT (только если есть Zigbee) | `/serve/zigbee2mqtt` | `zigbee2mqtt` |
| Node-RED | слой устройств: разбор данных, команды в устройства, контроль связи | `/serve/nodered` | `nodered` |
| Сервер MyHome | пользователи, хранение значений, автоматика (сценарии, режимы), приложение, Modbus, камеры, Telegram | `/serve/homeAutomation/server` | `server-myhome` |
| Приложение | веб-приложение (Vue), открывается по `/app/` | `/serve/client` | (отдаёт nginx) |
| nginx | отдаёт приложение, HTTPS и WSS снаружи | пакет ОС | `nginx` |

**Порты**

| Порт | Кто слушает | Кому доступен |
|---|---|---|
| 1883 | Mosquitto | только плата (`127.0.0.1`); локальная сеть — если Wi-Fi-устройства (Tasmota, Shelly) подключаются к брокеру напрямую |
| 1880 | Node-RED (редактор) | только локальная сеть, с паролем |
| 8080 | Zigbee2MQTT (веб-интерфейс) | только локальная сеть |
| 9200 | сервер — канал Node-RED (`WSR_PORT_IN`) | только плата (`WSR_HOST=127.0.0.1`), канал без пароля |
| 9202 | сервер — канал приложения (`WSD_PORT_IN`) | локальная сеть; снаружи — через nginx (wss) |
| 3010 | сервер — HTTP (`/health`, события камер) | только плата и камеры |
| 80/443 | nginx | локальная сеть и интернет |
| 9443 | nginx → 9202 (wss) | интернет (если нужен доступ снаружи) |

**Одно понятие — `dID`.** Это имя объекта (например `igumen`). Оно указывается у пользователей сервера, в
`devices.json` Node-RED и в имени файла данных `.configData/<dID>.json`. Один Node-RED обслуживает один `dID`;
сервер может принимать данные от нескольких объектов. Выберите `dID` заранее: латиница, цифры, `_`, `-`.

---

## 1. Подготовка системы

1. Обновить систему и поставить нужные пакеты:
   ```sh
   sudo apt update && sudo apt full-upgrade -y
   sudo apt install -y git curl rsync nano ca-certificates build-essential python3 \
                       mosquitto mosquitto-clients nginx
   sudo apt install -y ffmpeg          # только если будут камеры
   ```
2. Часовой пояс и синхронизация времени (от времени зависят расписания, сценарии и срок действия входа):
   ```sh
   sudo timedatectl set-timezone Europe/Moscow
   timedatectl                          # System clock synchronized: yes
   ```
3. Пользователь, от которого работают сервер, Node-RED и Zigbee2MQTT (без пароля для входа):
   ```sh
   sudo adduser --disabled-password --gecos "" myhome
   sudo usermod -aG dialout myhome      # доступ к USB-адаптерам Zigbee и RS-485
   ```
   Дальше команды «от имени myhome» выполняются как `sudo -u myhome -H <команда>` или в его оболочке:
   `sudo -iu myhome`.
4. Доступ к закрытому репозиторию (если репозиторий закрытый): ключ развёртывания только для чтения.
   ```sh
   sudo -iu myhome ssh-keygen -t ed25519 -N "" -f ~myhome/.ssh/id_ed25519
   sudo cat ~myhome/.ssh/id_ed25519.pub   # добавить в GitHub: репозиторий → Settings → Deploy keys
   ```
5. Файрвол (если используется `ufw`):
   ```sh
   sudo ufw allow OpenSSH
   sudo ufw allow 80,443/tcp
   sudo ufw allow from 192.168.0.0/16 to any port 1880,8080,9202 proto tcp   # своя локальная сеть
   sudo ufw allow 9443/tcp              # только если нужен доступ снаружи (раздел 8.4)
   sudo ufw enable
   ```

**Проверка:** `id myhome` показывает группу `dialout`; `timedatectl` — правильное время.

---

## 2. Диск /serve

Всё, что меняется во время работы (код, данные, настройки, журнал), хранится на отдельном диске `/serve`. На
платах с overlayroot это обязательно, на остальных — удобно: систему можно переставить, не трогая данные.
Подробно — [server/docs/serve-disk.md](server/docs/serve-disk.md); коротко:

```sh
lsblk                                         # найти диск, например /dev/sda1 (будет стёрт!)
sudo mkfs.ext4 -L serve /dev/sda1
sudo mkdir -p /serve
echo 'LABEL=serve  /serve  ext4  defaults,noatime,commit=60,x-systemd.device-timeout=20s  0  2' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload && sudo mount /serve
sudo mkdir -p /serve/{homeAutomation,client,nodered,zigbee2mqtt,mosquitto,logs/journal}
sudo chown myhome: /serve/{homeAutomation,client,nodered,zigbee2mqtt}
sudo chown mosquitto: /serve/mosquitto
```

Без отдельного диска (ПК без overlayroot) создайте `/serve` как обычный каталог — пути в инструкции те же.

**Проверка:** `findmnt /serve` — `ext4`, нужный диск.

Журнал systemd на `/serve` — [serve-disk.md, раздел 6](server/docs/serve-disk.md#6-журнал).

---

## 3. Node.js

Нужна версия 20 или новее, для статистики (`STATISTICS_ENABLED=true`) — 22.13 или новее; рекомендуется текущая LTS (24). Пакет NodeSource ставит `node` в `/usr/bin`:

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pnpm                       # нужен Zigbee2MQTT
node -v && npm -v && pnpm -v
```

Плата без пакетов NodeSource (редкие архитектуры) — архив с <https://nodejs.org/en/download> под `uname -m`
(`aarch64` → `linux-arm64`, `x86_64` → `linux-x64`, `armv7l` → `linux-armv7l`), распакованный в `/usr/local`.
Подробнее — [server/docs/systemd.md, раздел 2](server/docs/systemd.md#2-требования).

---

## 4. MQTT-брокер Mosquitto

1. Пользователи брокера (у каждого клиента — свой):
   ```sh
   sudo mosquitto_passwd -c /etc/mosquitto/passwd nodered      # -c — только для первого пользователя!
   sudo mosquitto_passwd /etc/mosquitto/passwd zigbee2mqtt
   sudo mosquitto_passwd /etc/mosquitto/passwd devices         # для Tasmota/Shelly/ESP, если есть
   sudo chown mosquitto: /etc/mosquitto/passwd && sudo chmod 600 /etc/mosquitto/passwd
   ```
2. Настройки — файл `/etc/mosquitto/conf.d/myhome.conf`:
   ```
   # Только плата. Если Wi-Fi-устройства подключаются к брокеру напрямую — 0.0.0.0 и файрвол.
   listener 1883 127.0.0.1
   allow_anonymous false
   password_file /etc/mosquitto/passwd
   ```
3. Хранение на `/serve`: в `/etc/mosquitto/mosquitto.conf` заменить строку `persistence_location` на
   ```
   persistence_location /serve/mosquitto/
   ```
   и привязать сервис к диску:
   ```sh
   sudo systemctl edit mosquitto
   #   [Unit]
   #   RequiresMountsFor=/serve
   sudo systemctl restart mosquitto && sudo systemctl enable mosquitto
   ```

**Проверка** (в двух терминалах):
```sh
mosquitto_sub -h 127.0.0.1 -u nodered -P 'пароль' -v -t 'test/#'
mosquitto_pub -h 127.0.0.1 -u nodered -P 'пароль' -t test/hello -m 1     # в первом окне: test/hello 1
```
`Connection refused: not authorised` — неверный логин или пароль; журнал — `journalctl -u mosquitto`,
`/var/log/mosquitto/mosquitto.log`.

---

## 5. Zigbee2MQTT (если есть Zigbee-устройства)

Подробная документация по адаптерам и устройствам — <https://www.zigbee2mqtt.io>.

1. Найти адаптер (вставлен в USB):
   ```sh
   ls -l /dev/serial/by-id/          # например usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_...-if00-port0
   ```
   Используйте путь `/dev/serial/by-id/...`: он не меняется после перезагрузки, в отличие от `/dev/ttyUSB0`.
2. Установка (от имени `myhome`):
   ```sh
   sudo -iu myhome
   git clone --depth 1 https://github.com/Koenkk/zigbee2mqtt.git /serve/zigbee2mqtt
   cd /serve/zigbee2mqtt && pnpm install --frozen-lockfile
   ```
3. Настройки — `/serve/zigbee2mqtt/data/configuration.yaml`:
   ```yaml
   homeassistant:
     enabled: false
   frontend:
     enabled: true
     port: 8080
   mqtt:
     base_topic: zigbee2mqtt
     server: mqtt://127.0.0.1:1883
     user: zigbee2mqtt
     password: 'пароль из шага 4'
   serial:
     port: /dev/serial/by-id/usb-...-if00-port0
     # adapter: zstack | ember | deconz | zigate — по модели адаптера (zigbee2mqtt.io → Supported Adapters)
   advanced:
     network_key: GENERATE
     pan_id: GENERATE
     ext_pan_id: GENERATE
   permit_join: false
   ```
   Если установленная версия при первом запуске предлагает мастер настройки в браузере (порт 8080) —
   пройдите его с теми же значениями.
4. Первый запуск вручную: `pnpm start` → в журнале `Connected to MQTT server`, `Zigbee2MQTT started!`; `Ctrl+C`.
5. Сервис — `/etc/systemd/system/zigbee2mqtt.service`:
   ```ini
   [Unit]
   Description=Zigbee2MQTT
   After=network.target mosquitto.service
   RequiresMountsFor=/serve

   [Service]
   User=myhome
   WorkingDirectory=/serve/zigbee2mqtt
   Environment=NODE_ENV=production
   ExecStart=/usr/bin/pnpm start
   Restart=on-failure
   RestartSec=10s
   StandardOutput=journal
   StandardError=journal

   [Install]
   WantedBy=multi-user.target
   ```
   (`which pnpm` — если путь другой, исправьте `ExecStart`.)
   ```sh
   sudo systemctl daemon-reload && sudo systemctl enable --now zigbee2mqtt
   ```
6. Подключение устройств: веб-интерфейс `http://<адрес платы>:8080` → **Permit join** → перевести устройство в
   режим сопряжения → дать устройству понятное имя (**Friendly name**, например `th_living`): оно станет частью
   топика `zigbee2mqtt/th_living`. После подключения всех устройств выключите Permit join.

**Проверка:** `mosquitto_sub -h 127.0.0.1 -u nodered -P '…' -v -t 'zigbee2mqtt/#'` — приходят сообщения
устройств.

---

## 6. Сервер MyHome

Подробно — [server/docs/systemd.md](server/docs/systemd.md) (сервис, логи, зависания, обновление).

1. Код и зависимости (от имени `myhome`):
   ```sh
   sudo -iu myhome
   git clone git@github.com:angeyniko/homeAutomation.git /serve/homeAutomation
   cd /serve/homeAutomation/server
   npm ci --omit=dev
   cp conf_example conf.env && chmod 600 conf.env
   ```
2. `conf.env` — обязательно проверить:

   | Параметр | Значение | Зачем |
   |---|---|---|
   | `JWT_SECRET` | `openssl rand -hex 32` | без постоянного секрета после каждого перезапуска все выходят из приложения |
   | `DEFAULT_USER_NAME`, `DEFAULT_USER_PASSWORD` | свои, пароль не короче 8 символов (`AUTH_MIN_PASSWORD_LEN`) | первый пользователь создаётся из них, если пользователей ещё нет; пароль временный — при первом входе приложение попросит задать свой |
   | `DEFAULT_USER_DID`, `DEFAULT_USER_SOURCE` | `dID` объекта (раздел 0) | объект первого пользователя |
   | `DEFAULT_USER_LEVEL` | `4` | первый пользователь — администратор системы: все объекты, их пользователи, уровень 4 назначает только он (`3` — администратор только своего объекта) |
   | `LOG_LEVEL` | `info` | `dev` — только для отладки; `dev_video` — отладка только видео (docs/camera-setup.md, раздел 6) |
   | `NODERED_ENABLED`, `WSR_PORT_IN`, `WSR_HOST` | `true`, `9200`, `127.0.0.1` | канал Node-RED |
   | `WSD_PORT_IN` | `9202` | канал приложения |
   | `TRUST_PROXY` | `true`, если приложение открывают через nginx (раздел 8) | реальный адрес клиента для ограничения попыток входа |
   | `MODBUS_ENABLED`, `MODBUS_RTU_ENABLED` | `false`, если нет Modbus | [docs/modbus-tcp.md](server/docs/modbus-tcp.md), [docs/modbus-rtu.md](server/docs/modbus-rtu.md). Modbus TCP: карта тегов `.configData/modbusMap.json` при первом запуске копируется из образца (ПР205) — проверьте адреса и `dID` под своё устройство (modbus-tcp.md, раздел 3) |
   | `VIDEO_ENABLED`, `VIDEO_MOCK_CAMERAS` | `false` / `0`, если нет камер | [docs/cameras.md](server/docs/cameras.md) |
   | `TELEGRAM_ENABLED` | `false`, пока бот не настроен | [docs/telegram.md](server/docs/telegram.md) |
   | `CAMERA_EVENT_TOKEN` | `openssl rand -hex 16`; пусто — клипы по движению выключены | видео по событию камеры — ниже, «Камеры: клип по движению» |

   Пути `DATA_DIR='./.configData'` и `USERS_FILE=./data/users.enc` оставьте как есть: они внутри каталога
   сервера, то есть на `/serve`. `conf.env`, `data/`, `.configData/` в git не попадают, `git pull` их не трогает.
3. Пробный запуск: `node serverapp.js` → в журнале `MyHome Server is running on port 3010`,
   `userStore готов: пользователей 1`; `Ctrl+C`.

   Перед запуском сервер проверяет настройку. `conf.env` ищется в текущей папке, затем в папке сервера; сервер
   переходит в папку, где он найден, и относительные пути из `conf.env` (`DATA_DIR`, `USERS_FILE`) считаются от неё —
   `node /serve/homeAutomation/server/serverapp.js` из любой папки работает так же, как из папки сервера.
   Строки `[startup] ✖` — сервер не запущен (код выхода 78): нет `conf.env`, пустой `DATA_DIR`, есть
   `data/users.enc` без `data/auth.key`, нет прав на `data/`.
   Строки `[startup] ⚠` — сервер работает, но что-то включено без настройки. Под каждой строкой — команды,
   которые нужно выполнить; после исправления запустите снова.
4. Сервис (из каталога сервера, от администратора):
   ```sh
   exit                                          # из оболочки myhome
   cd /serve/homeAutomation/server
   sudo ./deploy/install-service.sh --dry-run    # что будет установлено
   sudo ./deploy/install-service.sh
   ```
5. Пользователи (из каталога сервера, от имени `myhome`):
   ```sh
   sudo -u myhome node scripts/authAdmin.js list
   sudo -u myhome node scripts/authAdmin.js createUser ivan 'Пароль-12345' 2 igumen
   sudo -u myhome node scripts/authAdmin.js setPassword ivan 'Новый-пароль'   # он же — пароль по умолчанию
   sudo -u myhome node scripts/authAdmin.js resetPassword ivan                 # забыл пароль: вернуть пароль по умолчанию
   ```
   Уровни: `1` — просмотр, `2` — управление, `3` — администратор своего объекта (меню «Устройства», «Пользователи»),
   `4` — администратор системы: данные и пользователи любого объекта, назначает уровень 4.
   В приложении меню → «Пользователи» (`/app/users`): уровень, блокировка, сброс пароля, удаление, новый пользователь;
   уровень 3 видит и меняет только пользователей своего объекта (кроме уровня 4), уровень 4 — всех.
   **Обновление с прежней версии:** раньше уровень 3 видел все объекты; теперь — только свой. Владельцу системы
   назначьте уровень 4: `sudo -u myhome node scripts/authAdmin.js setLevel <логин> 4`.
   Сбросить свой пароль к паролю по умолчанию пользователь может сам: «Профиль» → «Сбросить пароль»; после входа
   с паролем по умолчанию его можно оставить («Оставить текущий пароль») или задать новый.
   Свой пароль пользователь меняет в приложении: «Профиль» → «Сменить пароль» (`/app/change-password`).
   Пароль, заданный администратором (`createUser`, `setPassword`), — пароль по умолчанию: `resetPassword` удаляет пароль,
   заданный пользователем, и возвращает его; при входе приложение попросит задать свой. У пользователей, сменивших
   пароль до этой версии, пароля по умолчанию нет (`list` → `default=no`) — им задайте новый через `setPassword`.
   После создания пользователей **удалите** `DEFAULT_USER_PASSWORD` из `conf.env` или замените на случайный.

**Камеры: клип по движению** (если есть камеры и Telegram). Камера при движении шлёт событие на сервер, сервер
пишет клип ffmpeg'ом, сохраняет на диск и отправляет подписчикам в Telegram. Настройка камеры —
[server/docs/camera-setup.md](server/docs/camera-setup.md), список камер — [server/docs/cameras.md](server/docs/cameras.md).
В `conf.env`:

| Параметр | Значение | Зачем |
|---|---|---|
| `CAMERA_EVENT_TOKEN` | `openssl rand -hex 16` | секрет в адресе, который вводится в камере |
| `CLIP_TMP_DIR` | `./tmp/motion-clips` (по умолчанию, на `/serve`) | временные файлы записи |
| `CLIP_KEEP_DIR` | например `/serve/clips` | клипы хранятся здесь и отправляются из файла; пусто — удаляются после отправки |
| `CLIP_KEEP_DAYS`, `CLIP_KEEP_MAX_MB` | `7`, `2048` | срок и объём хранилища клипов |
| `CLIP_RTSP_TIMEOUT_SEC` | `10` | камера молчит столько секунд — вместо клипа приходит «видео получить не удалось» с последним кадром |
| `CLIP_UPLOAD_MIN_KBIT` | `500` (медленный интернет) | предел загрузки клипа в Telegram = 120 с + размер / скорость; клипы не успевают уйти — уменьшите |
| `CLIP_TRANSCODE` | `true`, если камера отдаёт H.265 | Telegram воспроизводит только H.264 (грузит процессор) |
| `CLIP_INPUT_ARGS` | пусто | опции ffmpeg перед `-i` только для клипов. В журнале «клип N с вместо CLIP_SECONDS» — включите NTP в камере, затем попробуйте `-use_wallclock_as_timestamps 1` или `-fflags +genpts` ([camera-setup.md, раздел 6](server/docs/camera-setup.md#6-проверка)) |

Проверьте версию ffmpeg: `ffmpeg -version` — таймаут камеры подбирается по ней (4.x и 5+). Длину записанного клипа
сервер проверяет `ffprobe` (ставится вместе с ffmpeg, ищется рядом с `FFMPEG_PATH`); без него клипы работают, длина не проверяется. Отладка цепочки:
`LOG_LEVEL=dev_video` — в журнале строки `[VIDEO]` по каждому этапу ([camera-setup.md, раздел 6](server/docs/camera-setup.md#6-проверка));
после отладки верните `info`.

**Проверка:**
```sh
systemctl status server-myhome                 # active (running)
curl -s http://127.0.0.1:3010/health           # JSON с памятью и соединениями
journalctl -u server-myhome -n 30 --no-pager
```

---

## 7. Node-RED

Потоки (flows) хранятся в репозитории (`nodeRed/`), устройства объекта — в `devices.json`.
Подробно — [nodeRed/README.md](nodeRed/README.md), описание устройств по шагам — [nodeRed/SETUP.md](nodeRed/SETUP.md).

1. Установка:
   ```sh
   sudo npm install -g --unsafe-perm node-red
   which node-red                               # /usr/bin/node-red или /usr/local/bin/node-red
   ```
2. Каталог Node-RED и файл устройств (от имени `myhome`):
   ```sh
   sudo -iu myhome
   cp /serve/homeAutomation/nodeRed/flows.json /serve/nodered/flows.json
   cp /serve/homeAutomation/nodeRed/devices.example.json /serve/nodered/devices.json
   nano /serve/nodered/devices.json             # "dID": "<dID объекта>"; устройства можно добавить потом из приложения
   ```
3. Первый запуск создаёт `settings.js`: `node-red --userDir /serve/nodered`, дождаться `Started flows`, `Ctrl+C`.
4. Настройки — в начало `/serve/nodered/settings.js`, **перед** `module.exports = {`:
   ```js
   process.env.NR_DEVICES_FILE = process.env.NR_DEVICES_FILE || '/serve/nodered/devices.json';
   process.env.NR_MQTT_HOST = process.env.NR_MQTT_HOST || '127.0.0.1';
   process.env.NR_MQTT_PORT = process.env.NR_MQTT_PORT || '1883';
   process.env.NR_MQTT_USER = process.env.NR_MQTT_USER || 'nodered';
   process.env.NR_MQTT_PASSWORD = process.env.NR_MQTT_PASSWORD || 'пароль из шага 4';
   process.env.NR_MQTT_CLIENTID = process.env.NR_MQTT_CLIENTID || 'nodered-flows';
   ```
   В самом `module.exports` — пароль редактора (без него любой в сети может менять потоки):
   ```sh
   node-red admin hash-pw                      # ввести пароль → строка $2b$08$...
   ```
   ```js
   adminAuth: {
     type: "credentials",
     users: [{ username: "admin", password: "$2b$08$...", permissions: "*" }]
   },
   ```
   Затем `chmod 600 /serve/nodered/settings.js` и `exit`.
5. Сервис — `/etc/systemd/system/nodered.service`:
   ```ini
   [Unit]
   Description=Node-RED
   Wants=network-online.target
   After=network-online.target mosquitto.service server-myhome.service
   RequiresMountsFor=/serve

   [Service]
   User=myhome
   WorkingDirectory=/serve/nodered
   # Потолок памяти: 256 для плат с 1 ГБ RAM, 512 — с 2 ГБ и больше
   Environment=NODE_OPTIONS=--max-old-space-size=256
   ExecStart=/usr/bin/node-red --userDir /serve/nodered
   Restart=always
   RestartSec=5
   KillSignal=SIGINT
   SyslogIdentifier=nodered

   [Install]
   WantedBy=multi-user.target
   ```
   (путь из `which node-red`.)
   ```sh
   sudo systemctl daemon-reload && sudo systemctl enable --now nodered
   journalctl -u nodered -n 30 --no-pager      # User directory: /serve/nodered, Started flows
   ```

**Проверка:** редактор `http://<адрес платы>:1880` (логин admin), статусы узлов — таблица
[nodeRed/README.md, раздел 2.4](nodeRed/README.md#24-проверка). В журнале сервера —
`WSSNodeRED: dID привязан … → <dID>` и `[deviceCatalog] - <dID>: устройств N`.

Устройства дальше удобнее добавлять из приложения: меню **«Устройства» → «Поиск»** находит Zigbee-устройства
и незнакомые топики MQTT и предлагает готовое описание ([nodeRed/README.md, раздел 3.2](nodeRed/README.md#32-поиск-новых-устройств)); редактор —
[nodeRed/README.md, раздел 3.1](nodeRed/README.md#31-редактор-устройств-в-приложении). Как узнать, что присылает
устройство, и какие имена давать параметрам — [nodeRed/SETUP.md](nodeRed/SETUP.md), шаги 3–5.

---

## 8. Приложение (клиент) и nginx

Приложение — набор статических файлов. Собирать его удобнее на ПК (на плате с 1 ГБ памяти сборка идёт долго
и может не хватить памяти), затем скопировать на плату.

### 8.1. Адрес сервера для приложения

Приложение подключается к WS-каналу сервера по адресу, который задаётся **при сборке**. Файл
`client/.env.production.local` (в git не попадает):

| Как открывают приложение | Содержимое |
|---|---|
| только в локальной сети, `http://192.168.1.50/app/` | `VUE_APP_EXP=192.168.1.50`<br>`VUE_APP_PORT=9202` |
| снаружи по HTTPS, `https://home.example.ru/app/` (раздел 8.4) | `VUE_APP_EXP=home.example.ru`<br>`VUE_APP_PORT=9443` |

Протокол (`ws`/`wss`) выбирается сам по адресу страницы. Остальные параметры — `client/example.env`.

### 8.2. Сборка и копирование

На ПК с Node.js и git:
```sh
git clone git@github.com:angeyniko/homeAutomation.git && cd homeAutomation/client
nano .env.production.local
npm install
npm run build                                   # результат — client/dist
rsync -a --delete dist/ myhome@<адрес платы>:/serve/client/
```
(или на самой плате: `cd /serve/homeAutomation/client`, те же команды, затем
`rsync -a --delete dist/ /serve/client/`).

### 8.3. nginx — локальная сеть

`/etc/nginx/sites-available/myhome`:
```nginx
# Приложение MyHome в локальной сети: http://<адрес платы>/app/
server {
  listen 80 default_server;
  server_name _;                  # или адрес платы, например 192.168.1.50

  # Корень — сразу в приложение
  location = /    { return 302 /app/; }
  location = /app { return 301 /app/; }

  # Приложение (SPA): неизвестные пути → index.html; сам index.html не кешировать,
  # чтобы после обновления браузер сразу получал новую версию
  location /app/ {
    alias /serve/client/;
    try_files $uri $uri/ /app/index.html;
    add_header Cache-Control "no-cache";
  }

  # Статика с хешем в имени (js, css, картинки, шрифты) — кешировать надолго
  location ~* ^/app/(.+\.(?:js|css|svg|png|webp|jpg|ico|woff2?))$ {
    alias /serve/client/$1;
    expires 30d;
    add_header Cache-Control "public, immutable";
  }
}
```
Если приложение собирают на самой плате и не копируют в `/serve/client`, в обоих `alias` указать папку
сборки: `/serve/homeAutomation/client/dist/` и `/serve/homeAutomation/client/dist/$1`. Указывать
`client/` без `dist` нельзя — наружу попадут исходники и `.env.production.local`.

```sh
sudo ln -sf /etc/nginx/sites-available/myhome /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default    # иначе два default_server — nginx -t выдаст ошибку
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl edit nginx                      # [Unit] RequiresMountsFor=/serve
```
Проверка:
```sh
sudo -u www-data test -r /serve/client/index.html && echo "nginx читает"
curl -sI http://<адрес платы>/     | head -1    # 302
curl -sI http://<адрес платы>/app/ | head -1    # 200
```
Если nginx не может прочитать файлы (403 в `/var/log/nginx/error.log`) — дать право прохода по каталогам
и чтения: `sudo chmod o+x /serve` и `sudo chmod -R o+rX /serve/client` (для сборки на плате — `o+x` на
`/serve/homeAutomation` и `/serve/homeAutomation/client`, `o+rX` на `client/dist`).

### 8.4. Доступ снаружи (HTTPS)

Нужны доменное имя, указывающее на внешний адрес объекта, и проброс портов 80, 443, 9443 на роутере.

1. Сертификат: `sudo apt install -y certbot python3-certbot-nginx && sudo certbot --nginx -d home.example.ru`.
2. В `server { … }` с `listen 443 ssl`, который создал certbot, — те же `location`, что в 8.3.
3. WSS-канал приложения — отдельный блок в том же файле:
   ```nginx
   server {
     listen 9443 ssl;
     server_name home.example.ru;
     ssl_certificate     /etc/letsencrypt/live/home.example.ru/fullchain.pem;
     ssl_certificate_key /etc/letsencrypt/live/home.example.ru/privkey.pem;

     location / {
       proxy_pass http://127.0.0.1:9202;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_read_timeout 3600s;
     }
   }
   ```
4. В `conf.env` сервера `TRUST_PROXY=true`, перезапуск `sudo systemctl restart server-myhome`.
5. Приложение собрать с `VUE_APP_EXP=home.example.ru`, `VUE_APP_PORT=9443` (8.1).

**Проверка:** `http://<адрес платы>/app/` (или `https://home.example.ru/app/`) → экран входа → вход
пользователем из раздела 6. После входа видна «Панель управления»; в журнале сервера — соединение VUE.

---

## 9. Проверка всей цепочки

| # | Что сделать | Что должно быть |
|---|---|---|
| 1 | `systemctl is-active mosquitto zigbee2mqtt nodered server-myhome nginx` | пять раз `active` |
| 2 | `mosquitto_sub -h 127.0.0.1 -u nodered -P '…' -v -t '#'` | сообщения устройств |
| 3 | Node-RED, вкладка «1. Инициализация», «Разбор конфигурации» | зелёный, `<dID>: устройств N, точек M` |
| 4 | Приложение → меню «Устройства» (уровень 3) | список устройств из `devices.json`; «Поиск» находит новые устройства |
| 5 | Изменить значение на устройстве (подышать на датчик, нажать кнопку) | значение на «Панели управления» меняется за 1–2 с |
| 6 | Переключить реле или изменить уставку в приложении | устройство выполняет команду; в `mosquitto_sub` — сообщение в `…/set` |
| 7 | Выключить устройство на время больше его `timeoutSec` | сообщение «Нет связи с устройством» в приложении (меню «Сообщения») |
| 8 | Приложение → меню «Сценарии» → нажать заголовок «Сценарии» (откроется «Режимы»); включить «Охрана» | «Все дома» выключился; строка «Режим: 🛡️ Охрана» на главном экране; в Telegram — «Охрана включена»; в журнале сервера `[modeService] … Node-RED: 1`; в `/serve/nodered/modes.json` — `"guard"`. Вернуть «Все дома» |
| 9 | `sudo reboot` | после загрузки всё работает без вмешательства, пункты 1–5 выполняются; режимы работы те же, что до перезагрузки |

---

## 10. Включение overlayroot

Только на платах, где корневая система на SD-карте или eMMC. Включать **после** того, как всё настроено и
проверено (раздел 9).

```sh
sudo apt install -y overlayroot
echo 'overlayroot="tmpfs:recurse=0"' | sudo tee /etc/overlayroot.local.conf
sudo reboot
findmnt /                      # overlay
findmnt /serve                 # ext4 — не overlay
```

`recurse=0` обязателен: иначе overlay накроет и `/serve`, и все изменения будут пропадать после перезагрузки.
Изменения системы (пакеты, `/etc`) после включения — через `sudo overlayroot-chroot`; всё на `/serve` — как
обычно. Подробно — [server/docs/serve-disk.md](server/docs/serve-disk.md).

---

## 11. Обновление

| Что | Команды |
|---|---|
| Сервис сервера (если менялся `server/deploy/`, например переименование `myhome-server` → `server-myhome` в 0.0.3.8) | `cd /serve/homeAutomation/server && sudo ./deploy/install-service.sh` — прежний сервис удаляется сам ([systemd.md, раздел 3](server/docs/systemd.md)) |
| Сервер | `cd /serve/homeAutomation && sudo -u myhome git pull && cd server && sudo -u myhome npm ci --omit=dev && sudo systemctl restart server-myhome` |
| Потоки Node-RED | после `git pull`: редактор → **Меню → Импорт → `/serve/homeAutomation/nodeRed/flows.json` → Заменить → Развернуть** ([README 2.3](nodeRed/README.md#23-обновление-потоков)); или `cp nodeRed/flows.json /serve/nodered/` и `sudo systemctl restart nodered` |
| Приложение | сборка и `rsync` (8.2); после обновления пользователям достаточно перезагрузить страницу |
| Zigbee2MQTT | `sudo systemctl stop zigbee2mqtt`, `cd /serve/zigbee2mqtt && git pull && pnpm install --frozen-lockfile`, `sudo systemctl start zigbee2mqtt` (перед этим — копия `data/`) |
| Node.js, Mosquitto, nginx, Node-RED | `sudo apt update && sudo apt upgrade`, `sudo npm install -g --unsafe-perm node-red` — с overlayroot внутри `overlayroot-chroot` |

**Сервер и приложение обновляются вместе: у них одна версия.** Потоки Node-RED обновляйте, когда в выпуске вышла их
новая версия (в «Истории» `server/README.md` указано, менялся ли Node-RED); иначе у них остаётся прежний номер — это нормально.
Проверка после обновления: в журнале сервера нет ошибки `[version] - Node-RED …` (потоки новее сервера или без версии),
а в приложении («Настройки» → «Версия») — предупреждения о разных версиях приложения и сервера.
Какие версии совместимы и как узнать версию каждой части — `VERSION.md` (одинаковый в [server](server/VERSION.md), [client](client/VERSION.md), [nodeRed](nodeRed/VERSION.md)).

`devices.json`, `conf.env`, данные сервера и `data/` Zigbee2MQTT при обновлении не меняются.

**Режимы работы (0.0.3.8).** Новые файлы создаются сами: на сервере `.configData/<dID>_modes.json` (при первом
обращении, с режимом «Все дома»), в Node-RED — `/serve/nodered/modes.json` (копия режимов сервера; путь можно
задать `NR_MODES_FILE` в `settings.js`, как `NR_SCENARIOS_FILE`). Для условий «режим» в сценариях потоки Node-RED
нужно обновить (импорт `flows.json`, строка выше). Описание — [server/docs/modes.md](server/docs/modes.md).

**Движение в кадре (0.0.3.8).** Настройки камер (иконка 🔔 на карточке камеры) хранятся в
`.configData/<dID>_camera_alerts.json` — файл создаётся при первой правке; до неё камеры работают как раньше
(только видео в Telegram). Новых переменных `conf.env` нет. Описание — [server/docs/camera-alerts.md](server/docs/camera-alerts.md).

**Свои названия параметров (0.0.3.9).** Хранятся в `.configData/<dID>_titles.json` — файл создаётся при
первом переименовании; `devices.json` и потоки Node-RED не меняются. Описание — [server/docs/param-titles.md](server/docs/param-titles.md).

**Меню Telegram-бота (0.0.4.0).** Что видно в `/info` (комнаты, параметры, камеры) — меню приложения
→ «Telegram-бот» (уровень 3+). Хранится в `.configData/<dID>_telegram_menu.json` — файл создаётся при первом
сохранении; нет файла — видно всё. Уведомления от этой настройки не зависят. Новых переменных `conf.env` нет.
Описание — [server/docs/telegram.md, раздел 4.5](server/docs/telegram.md).

**Сценарии выполняет сервер (0.0.4.0).** Новая переменная `conf.env` сервера
`AUTOMATION_ENGINE=server` (по умолчанию, можно не добавлять); `nodered` — вернуть выполнение движку Node-RED.
Обновлять сервер и потоки Node-RED вместе: новые потоки при `server` показывают статус «сценарии выполняет
сервер». Сценарии менять не нужно. Проверка: в журнале сервера при старте
`[automation] - сценарии выполняет сервер: объектов N`, при срабатывании — `[automation] - <dID>: <id>: сработал`.
Описание — [server/docs/scenarios.md](server/docs/scenarios.md).

**Регуляторы (0.0.4.0).** Меню приложения → «Регулирование» (правка — уровень 3+). Хранятся в
`.configData/<dID>_regulators.json` — файл создаётся при первом сохранении; нет файла — регуляторов нет. Новых
переменных `conf.env` нет. Выполняет сервер вместе со сценариями. Проверка: новый регулятор создаётся в режиме
«Тест» — в журнале сервера `[automation] - <dID>: <id>: нагрев — измерено …, уставка …`, команд нет.
Описание — [server/docs/regulators.md](server/docs/regulators.md).

**ИК-передатчики и безопасные значения (0.0.4.0).** Обновлять сервер, приложение и потоки Node-RED
вместе. Выученные ИК-коды Node-RED хранит в `ir_codes.json` рядом с `devices.json` (`NR_IR_CODES_FILE`; при
overlayroot — на диске `/serve`), файл создаётся при первом обучении. Коды кондиционера, выученные раньше в своём
потоке, уже перенесены в `nodeRed/ir_codes.example.json` (устройство `ufo_r11`): скопируйте его в
`ir_codes.json` рядом с `devices.json`, id передатчика в `devices.json` должен совпадать. Остальные коды —
«Устройства» → «ИК-коды». Новая настройка
`devices.json`: `defaults.safeAfterSec` (по умолчанию 300) и `safe` у точек. Описание —
[nodeRed/README.md, разделы 3.3–3.4](nodeRed/README.md); подключение передатчика и обучение кодов по шагам —
[nodeRed/SETUP.md, Шаг 9а](nodeRed/SETUP.md).

**Запись config-файла раз в 3 минуты (0.0.4.1).** Новая переменная `conf.env` сервера
`CONFIG_FLUSH_SEC=180` (можно не добавлять — это значение по умолчанию; 15…3600): как часто значения датчиков
пишутся в `.configData/<dID>.json` на диск. Пользователи, уведомления и автоматика видят значения сразу.
Останавливать сервер штатно (`sudo systemctl stop server-myhome`) — тогда файл записывается перед выходом.
Проверка: при старте в журнале `значения датчиков пишутся в config-файлы раз в 180 с`.

**Статистика (0.0.4.1).** Графики и журнал событий — меню приложения «Статистика» (просмотр — уровень 1,
что записывать — уровень 2) и `/chart` в Telegram. По умолчанию **выключена**; включить — `STATISTICS_ENABLED=true`
в `conf.env` сервера и перезапуск. Нужен Node.js 22.13+ (раздел 3). Новые пакеты сервера ставит `npm ci` из строки
«Сервер» выше. Остальные переменные можно не добавлять — значения по умолчанию:

| Параметр | По умолчанию | Зачем |
|---|---|---|
| `STATISTICS_DIR` | `.configData/statistics` | файлы `<dID>.sqlite` (на `/serve`, не на overlayroot) |
| `STATISTICS_FLUSH_SEC` | `180` | как часто накопленное пишется на диск (15…3600 с) |
| `STATISTICS_RAW_DAYS`, `STATISTICS_5M_DAYS`, `STATISTICS_1H_DAYS`, `STATISTICS_EVENTS_DAYS` | `30`, `365`, `1825`, `365` | сроки хранения: все значения, свёртки по 5 мин и по часу, события |
| `STATISTICS_MAX_MB` | `500` | предел всех файлов; больше — удаляется самое старое (`0` — без предела) |

Настройки прежней «Аналитики» (`.configData/<dID>_statistics.json`) переводятся сами; старых записанных значений не
было — графики начинаются с момента включения. Проверка: при старте в журнале `[statistics] - статистика
включена: …`; в приложении появляется пункт меню «Статистика». Описание — [server/docs/statistics.md](server/docs/statistics.md).

---

## 12. Резервные копии

Код восстанавливается из git. Копировать нужно настройки и данные объекта:

```sh
sudo tar -czf /serve/backup-$(date +%F).tgz --exclude=node_modules -C /serve \
  homeAutomation/server/conf.env homeAutomation/server/data homeAutomation/server/.configData \
  nodered zigbee2mqtt/data
```

Статистика (`.configData/statistics/`, если включена) попадает в копию вместе с `.configData`; чтобы файлы
SQLite были целыми, делайте копию при остановленном сервере (`sudo systemctl stop server-myhome`).

Важнее всего: `server/data/` (пользователи и ключ шифрования — без ключа файл пользователей не прочитать),
`zigbee2mqtt/data/` (сеть Zigbee — без неё все устройства придётся подключать заново), `nodered/devices.json`.
Копию держите **не на плате** (ПК, облако). Откат неудачной правки устройств — `devices.backup-N.json`
([nodeRed/README.md, 3.1](nodeRed/README.md#31-редактор-устройств-в-приложении)).

---

## 13. Если что-то не работает

| Признак | Где смотреть | Частая причина |
|---|---|---|
| Сервис не запускается после перезагрузки, `Dependency failed` | `journalctl -b -u <сервис>`, `findmnt /serve` | диск `/serve` не смонтировался |
| Приложение: белый экран или 404 | `sudo nginx -t`, `ls /serve/client/index.html` | не скопирована сборка, ошибка в `alias` |
| Приложение: 403 Forbidden | `sudo -u www-data test -r /serve/client/index.html`, `/var/log/nginx/error.log` | у nginx нет прав на каталоги — `chmod` из 8.3 |
| Приложение: «нет связи с сервером» | консоль браузера (F12), `ss -ltnp \| grep 9202` | `VUE_APP_EXP`/`VUE_APP_PORT` при сборке не тот адрес; файрвол; на HTTPS — нет блока 9443 |
| Сервер не запускается, в журнале `[startup] ✖` | `journalctl -u server-myhome -n 40` | ошибка настройки; команды для исправления — в тех же строках ([systemd.md, раздел 10](server/docs/systemd.md#10-если-сервис-не-запускается)) |
| Сервер работает, но вход невозможен: `ошибка userStore` | `journalctl -u server-myhome \| grep userStore` | `users.enc` и `auth.key` из разных копий; ключ потерян |
| Все выходят из приложения после перезапуска сервера | `conf.env` | пустой `JWT_SECRET` |
| Node-RED: «MQTT вход» не подключён | `/var/log/mosquitto/mosquitto.log` | `not authorised` — логин/пароль в `settings.js` |
| Node-RED: «Разбор конфигурации» жёлтый/красный | статус узла, панель отладки, приложение → «Устройства» | ошибка в `devices.json`; работает рабочая копия |
| Данные не доходят до приложения | журнал сервера: `WSSNodeRED: dID привязан` | `dID` в `devices.json` не совпадает с `dID` пользователя |
| Сервер «жив, но не отвечает» | [systemd.md, раздел 6](server/docs/systemd.md#6-зависание-или-утечка-памяти-как-понять-что-происходит) | проверка `/health` перезапустит его сама |
| После перезагрузки пропали правки | `findmnt /serve` | overlayroot без `recurse=0` или файл лежит не на `/serve` |
| Zigbee2MQTT не стартует | `journalctl -u zigbee2mqtt` | неверный `serial.port`/`adapter`; нет группы `dialout` |

Подробная диагностика: сервер — [server/docs/systemd.md](server/docs/systemd.md), Node-RED —
[nodeRed/README.md, раздел 9](nodeRed/README.md#9-диагностика), устройства — [nodeRed/SETUP.md, «Частые ошибки»](nodeRed/SETUP.md#частые-ошибки).
