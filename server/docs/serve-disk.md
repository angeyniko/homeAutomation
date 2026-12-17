# Диск `/serve`: сервер, приложение, Node-RED, логи

На слабых платах (OrangePi и подобных) корневая система работает через **overlayroot**: всё, что записано
на корневой диск во время работы, пропадает после перезагрузки. Это защищает SD-карту, но всё, что меняется,
должно лежать на отдельном диске, смонтированном без overlay. Это диск `/serve`.

Без `/serve` после перезагрузки пропадает:

- правка устройств из приложения (`devices.json`, его резервные копии и рабочая копия);
- сценарии Node-RED (`scenarios.json`);
- данные сервера (`.configData`), пользователи (`users.enc`) и журнал.

## 1. Что где лежит

```
/serve/
├── homeAutomation/    клон репозитория (git pull — обновление)
│   └── server/                  рабочий каталог сервиса myhome-server
│       ├── conf.env
│       ├── data/users.enc       USERS_FILE
│       ├── .configData/         DATA_DIR: <dID>.json, <dID>_devices.json, modbusMap.json, cameras.json
│       └── tmp/                 клипы камер (CLIP_TMP_DIR по умолчанию)
├── client/            собранное приложение (содержимое client/dist), отдаётся по /app/
├── nodered/           userDir Node-RED
│   ├── settings.js, flows.json, flows_cred.json
│   ├── devices.json             NR_DEVICES_FILE
│   ├── devices.last-good.json   рабочая копия (пишет Node-RED)
│   ├── devices.backup-1…5.json  копии перед каждой правкой из приложения
│   └── scenarios.json           NR_SCENARIOS_FILE (по умолчанию рядом с devices.json)
└── logs/
    └── journal/                 журнал systemd (bind-mount в /var/log/journal)
```

Видеоархив (`VIDEO_TMP_DIR`, `NOTIFICATION_MEDIA_DIR`) по-прежнему можно держать на отдельном диске `/video`.

## 2. Подключение диска

1. Файловая система и метка (диск без данных — всё на нём будет стёрто):
   ```sh
   lsblk                                  # найти диск, например /dev/sda1
   sudo mkfs.ext4 -L serve /dev/sda1
   sudo mkdir -p /serve
   ```
2. `/etc/fstab` (при overlayroot — через `sudo overlayroot-chroot`, иначе правка пропадёт):
   ```
   LABEL=serve  /serve  ext4  defaults,noatime,commit=60,x-systemd.device-timeout=20s  0  2
   ```
   - `noatime`, `commit=60` — меньше записей на флеш-память;
   - без `nofail`: если диск не подключился, сервисы не запустятся и не начнут писать во временный overlay
     (данные пропали бы после перезагрузки незаметно).
3. **overlayroot не должен накрывать `/serve`.** В `/etc/overlayroot.conf` (или `overlayroot.local.conf`):
   ```
   overlayroot="tmpfs:recurse=0"
   ```
   `recurse=0` — overlay только на корень, остальные диски из fstab монтируются как есть. Проверка после
   перезагрузки:
   ```sh
   findmnt /serve          # SOURCE — /dev/sda1, FSTYPE — ext4 (не overlay)
   touch /serve/.probe && sudo reboot   # после загрузки файл на месте
   ```

## 3. Сервер

```sh
sudo mkdir -p /serve/homeAutomation && sudo chown "$USER" /serve/homeAutomation
git clone git@github.com:angeyniko/homeAutomation.git /serve/homeAutomation
cd /serve/homeAutomation/server && npm ci --omit=dev
cp conf_example conf.env && nano conf.env     # DATA_DIR='./.configData', USERS_FILE=./data/users.enc
sudo deploy/install-service.sh                # каталог сервиса — /serve/homeAutomation/server
```

Сервис `myhome-server` ждёт монтирования рабочего каталога (`RequiresMountsFor` в unit-файле): без диска он
не запустится, а в журнале будет `Dependency failed`. Перенос с прежнего места: остановить сервис, скопировать
каталог (`rsync -a /opt/myhome/ /serve/homeAutomation/`), заново выполнить `install-service.sh` из нового
каталога. Дальше всё как в [systemd.md](systemd.md), только вместо `/opt/myhome` — `/serve/homeAutomation`.

## 4. Приложение

Содержимое `client/dist` — в `/serve/client`; веб-сервер (nginx) отдаёт его по адресу `/app/`, например:

```nginx
location /app/ {
  alias /serve/client/;
  try_files $uri $uri/ /app/index.html;
}
```

Обновление — скопировать новую сборку поверх (`rsync -a --delete dist/ /serve/client/`).

## 5. Node-RED

1. Перенести userDir (Node-RED остановлен):
   ```sh
   sudo systemctl stop nodered
   sudo rsync -a /root/.node-red/ /serve/nodered/      # путь — строка «User directory» в журнале Node-RED
   ```
2. Запуск с новым каталогом — `sudo systemctl edit nodered`:
   ```ini
   [Unit]
   RequiresMountsFor=/serve

   [Service]
   ExecStart=
   ExecStart=/usr/bin/env node-red-pi $NODE_OPTIONS $NODE_RED_OPTIONS --userDir /serve/nodered
   ```
   (первую строку `ExecStart` из `systemctl cat nodered` повторите со своим путём — добавляется только `--userDir`).
3. В `/serve/nodered/settings.js`:
   ```js
   process.env.NR_DEVICES_FILE = process.env.NR_DEVICES_FILE || '/serve/nodered/devices.json';
   ```
4. `sudo systemctl daemon-reload && sudo systemctl start nodered`; в журнале — `User directory : /serve/nodered`,
   статус «Разбор конфигурации» зелёный.

Правка устройств из приложения пишет `devices.json` и резервные копии в каталог `NR_DEVICES_FILE`. Если этот
каталог остался под overlayroot, правки будут работать до перезагрузки и потом пропадут.

## 6. Журнал

```sh
sudo mkdir -p /serve/logs/journal
sudo systemctl stop systemd-journald
sudo rsync -a /var/log/journal/ /serve/logs/journal/
```

В `/etc/fstab` (через `overlayroot-chroot`):

```
/serve/logs/journal  /var/log/journal  none  bind,x-systemd.requires-mounts-for=/serve  0  0
```

После перезагрузки: `findmnt /var/log/journal`, `journalctl --disk-usage`, `journalctl -b -1` показывает
предыдущую загрузку. Размер журнала ограничивает `deploy/journald-myhome.conf` (docs/systemd.md).

## 7. Резервное копирование

Код восстанавливается из git; копировать нужно настройки и данные: `server/conf.env`, `server/data`,
`server/.configData` и `/serve/nodered` (без `node_modules`), например раз в сутки:

```sh
tar -czf /serve/backup-$(date +%F).tgz --exclude=node_modules -C /serve \
    homeAutomation/server/conf.env homeAutomation/server/data homeAutomation/server/.configData nodered
```
