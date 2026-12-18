# Сервер MyHome как сервис systemd

Сервер (`serverapp.js`) работает как сервис systemd `server-myhome`: запускается при загрузке,
перезапускается при падении и при зависании, пишет логи в журнал systemd.

Подходит для любой платы с Linux и systemd: Orange Pi / Raspberry Pi (Armbian, Debian, Ubuntu),
мини-ПК, обычный ПК. Лимиты памяти установщик подбирает по объёму RAM платы.

## 1. Что входит

| Файл (каталог `deploy/`) | Куда устанавливается | Назначение |
|---|---|---|
| `server-myhome.service` | `/etc/systemd/system/` | сервис сервера |
| `myhome-healthcheck.service`, `.timer`, `.sh` | `/etc/systemd/system/` (скрипт остаётся в `deploy/`) | раз в минуту проверяет, отвечает ли сервер; если 3 раза подряд нет — перезапускает |
| `journald-myhome.conf` | `/etc/systemd/journald.conf.d/myhome.conf` | ограничивает размер журнала (по умолчанию 200 МБ) и сохраняет его между перезагрузками |
| `install-service.sh` | — | установка, проверка и удаление |

**Зачем отдельная проверка.** `Restart=always` перезапускает сервер, только если процесс *завершился*.
Зависший процесс жив, и systemd его не трогает. Проверка по таймеру запрашивает
`http://127.0.0.1:<SERVER_PORT>/health`: зависший сервер не отвечает, и его перезапускают.

**Диск `/serve`.** На платах с overlayroot сервер, приложение, Node-RED и журнал размещаются на отдельном
диске `/serve` — см. [serve-disk.md](serve-disk.md). Видео (архив камер, клипы по движению, кадры уведомлений —
`VIDEO_TMP_DIR`, `CLIP_TMP_DIR`, `NOTIFICATION_MEDIA_DIR` в `conf.env`) — в `/video`. Сервис ждёт монтирования
своего каталога и `/video` (`RequiresMountsFor=<каталог сервера> /video`): без них данные записались бы во временный
overlay и пропали после перезагрузки. Если `/video` — не отдельный диск, строка ничего не требует.

## 2. Требования

- **systemd** (есть во всех перечисленных системах): `systemctl --version`.
- **Node.js 20 или новее**: `node -v`. Если версия старше или Node нет, поставьте LTS-версию:
  - пакетом NodeSource (<https://github.com/nodesource/distributions>);
  - или архивом с <https://nodejs.org/en/download> под архитектуру платы (`uname -m`: `aarch64` — `linux-arm64`,
    `x86_64` — `linux-x64`), распакованным в `/usr/local`.
  - Node из **nvm** тоже работает, но лежит в домашнем каталоге: после смены версии в nvm переустановите сервис
    (раздел 7).
- **curl** — для проверки `/health`: `sudo apt install curl`.
- **ffmpeg** — если подключены камеры: `sudo apt install ffmpeg`.

## 3. Установка

```sh
# 1. Код сервера — в постоянный каталог, например /opt/myhome
sudo mkdir -p /opt/myhome && sudo chown "$USER" /opt/myhome
git clone git@github.com:angeyniko/homeAutomation.git /opt/myhome
cd /opt/myhome/server

# 2. Зависимости (без пакетов для разработки и тестов)
npm ci --omit=dev

# 3. Настройки: образец — conf_example
cp conf_example conf.env
nano conf.env
```

В `conf.env` обязательно проверьте:

- `JWT_SECRET` — постоянный секрет длиной не меньше 32 символов (`openssl rand -hex 32`).
  **Без него после каждого перезапуска сервиса все пользователи выходят из приложения.**
- `LOG_LEVEL=info` (или `error`). Уровень `dev` пишет каждое сообщение и каждый запрос Modbus — только для отладки.
- `VIDEO_MOCK_CAMERAS=0` на рабочем объекте: муляж камеры — постоянно работающий ffmpeg.
  Если `cameras.json` уже создан с муляжами, удалите из него камеры с `"source": "test"`.

```sh
# 4. Посмотреть, что будет установлено (ничего не меняет)
sudo ./deploy/install-service.sh --dry-run

# 5. Установить и запустить
sudo ./deploy/install-service.sh
```

Установщик проверяет Node.js, `node_modules`, `conf.env`, определяет пользователя, путь к `node` и порт,
создаёт unit-файлы, включает автозапуск и запускает сервис.

### Параметры установщика

| Параметр | По умолчанию | Что задаёт |
|---|---|---|
| `--user ИМЯ` | владелец каталога сервера | от чьего имени работает сервер |
| `--heap-mb N` | RAM ≤ 1 ГБ → 256, ≤ 2 ГБ → 512, больше → 1024 | потолок кучи V8, МБ |
| `--memory-max ЗНАЧЕНИЕ` | 75 % RAM | общий лимит памяти сервера вместе с ffmpeg камер (`600M`, `2G`, `infinity`) |
| `--journal-max ЗНАЧЕНИЕ` | `200M` | максимальный размер журнала systemd |
| `--no-healthcheck` | — | не ставить проверку `/health` |
| `--no-journald` | — | не менять настройки журнала |
| `--no-start` | — | установить, но не запускать |
| `--dry-run` | — | только показать результат |
| `--uninstall` | — | остановить и удалить сервис |

Сервер работает от непривилегированного пользователя. Установщик добавляет ему группы `dialout`
(RS-485, Modbus RTU), `gpio` и `video`, если они есть в системе.

### Переход со своего unit-файла или с прежнего имени

Сервис называется **`server-myhome`** (файл `/etc/systemd/system/server-myhome.service`, в журнале —
`SyslogIdentifier=server-myhome`). До версии 0.0.3.8 он назывался `myhome-server`.

- **Был свой `server-myhome.service`, написанный вручную** — установщик заменит его файлом из шаблона.
  Особые настройки (другой путь к `node`, переменные окружения, лимиты) перенесите в дополнение
  `sudo systemctl edit server-myhome` (раздел 7) — оно не перезаписывается. Сравнить до установки:
  `systemctl cat server-myhome` и `sudo ./deploy/install-service.sh --dry-run`.
- **Был `myhome-server` (прежние версии)** — установщик сам остановит и удалит его, а дополнения из
  `systemctl edit` (`myhome-server.service.d/`) перенесёт под новое имя. Старые записи журнала остаются под
  прежним именем: `journalctl -u myhome-server`.
- Проверка `/health` после установки перезапускает `server-myhome.service` (`SERVICE` в `myhome-healthcheck.service`).

Что даёт шаблон по сравнению с типичным самодельным unit-файлом:

| Параметр | Зачем |
|---|---|
| `Restart=always`, `RestartPreventExitStatus=78`, `StartLimitIntervalSec=0` | перезапуск при любом завершении, кроме ошибки настройки (код 78, раздел 10): её перезапуск не исправит, а журнал засыпало бы одной ошибкой каждые 5 с |
| `After=network-online.target` вместе с `Wants=` | ждать сеть: Telegram и выгрузка в S3 при загрузке стартуют уже со связью (`Wants=` без `After=` не ждёт) |
| `RequiresMountsFor=<каталог сервера> /video` | не запускаться без дисков с данными и видео |
| `KillMode=mixed`, `KillSignal=SIGTERM`, `TimeoutStopSec=20` | при остановке сигнал получает только сервер: он сам корректно останавливает ffmpeg камер и закрывает соединения; оставшиеся процессы — SIGKILL через 20 с |
| `--max-old-space-size`, `MALLOC_ARENA_MAX=2`, `MemoryMax` | при утечке памяти процесс перезапускается, а не уходит в своп |
| `LogRateLimitIntervalSec`, `LogRateLimitBurst` | защита журнала от лавины сообщений |
| `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full` | умеренная изоляция; `/sys` открыт — через него работает замок (GPIO) |

## 4. Управление

```sh
sudo systemctl status server-myhome       # состояние, PID, память, последние строки лога
sudo systemctl restart server-myhome      # перезапуск (например, после правки conf.env)
sudo systemctl stop server-myhome         # остановка (проверка /health в это время не вмешивается)
sudo systemctl start server-myhome
sudo systemctl disable server-myhome      # не запускать при загрузке
sudo systemctl enable server-myhome       # снова запускать при загрузке
systemctl list-timers myhome-healthcheck  # когда следующая проверка /health
```

Остановка корректная: сервер сам завершает ffmpeg, Modbus и соединения (до 10 с).
Если что-то зависло, через 20 с systemd завершает оставшиеся процессы принудительно.

## 5. Логи

```sh
journalctl -u server-myhome -f                  # в реальном времени
journalctl -u server-myhome --since "1 hour ago"
journalctl -u server-myhome -b -1               # предыдущая загрузка: что было перед перезагрузкой
journalctl -u server-myhome -p err              # только ошибки
journalctl -u myhome-healthcheck                # проверки /health и перезапуски из-за зависания
journalctl --disk-usage                         # сколько места занимает журнал
```

Журнал не растёт бесконечно: размер ограничен (`--journal-max`), записи старше месяца удаляются.

## 6. Зависание или утечка памяти: как понять, что происходит

**Строка `[health]`** — раз в 5 минут (`HEALTH_LOG_INTERVAL_MIN` в `conf.env`):

```
[health] - работает 3600 с; память: RSS 98 МБ, heap 15/22 МБ, external 4 МБ;
цикл событий: p99 2 мс, max 12 мс; ресурсов 12; VUE 2, nRED 1, ...
```

```sh
journalctl -u server-myhome | grep '\[health\] - работает' | tail -20
```

| Что видно | Что это значит |
|---|---|
| `heap` (первое число) растёт от строки к строке часами и не падает | утечка памяти в коде сервера |
| `RSS` вырос после пиковой нагрузки и стоит на месте, `heap` в норме | это не утечка: память занята после пика, процесс работает нормально |
| растёт `ресурсов` при постоянном числе `VUE`/`nRED` | не закрываются сокеты, таймеры или процессы |
| `цикл событий: p99` сотни мс и больше | сервер отвечает с задержкой: занят тяжёлой операцией |
| ошибка `цикл событий был заблокирован N мс` | сервер «замирал» на N мс |
| в `journalctl -u myhome-healthcheck`: «сервер не отвечает — перезапускаем» | сервер был жив, но не отвечал; проверка его перезапустила |
| в `systemctl status`: `oom-kill` или `memory limit` | превышен `MemoryMax`: systemd завершил сервис и запустил заново |

**Состояние прямо сейчас** (только с самой платы):

```sh
curl -s http://127.0.0.1:3010/health
```

Ответ в формате JSON: память, задержки цикла событий, самая долгая блокировка с момента запуска (`maxStallMs`),
соединения. С другого компьютера адрес отвечает 404.

## 7. Изменение настроек

**Параметры сервера** — в `conf.env`, затем `sudo systemctl restart server-myhome`.

**Параметры сервиса** (память, переменные окружения) — без правки установленного unit-файла, через дополнение:

```sh
sudo systemctl edit server-myhome
```

Пример — поднять лимиты на ПК с большим числом камер:

```ini
[Service]
MemoryMax=3G
ExecStart=
ExecStart=/usr/bin/node --max-old-space-size=1536 /opt/myhome/server/serverapp.js
```

Пустая строка `ExecStart=` обязательна: она отменяет команду из основного файла.
Путь к `node` смотрите в `systemctl cat server-myhome`.

**Проверка `/health`** — частота в `myhome-healthcheck.timer` (`OnUnitActiveSec`), порог в
`myhome-healthcheck.service` (`FAILS_BEFORE_RESTART`, `HEALTH_TIMEOUT_S`). Меняются так же: `systemctl edit`.

**Сменился путь к node, каталог или пользователь** — просто повторите установку: `sudo ./deploy/install-service.sh`.
Дополнения из `systemctl edit` сохранятся.

## 8. Обновление сервера

```sh
cd /opt/myhome
git pull
cd server && npm ci --omit=dev
sudo systemctl restart server-myhome
journalctl -u server-myhome -n 50        # проверить, что запустился без ошибок
```

Если в обновлении менялись файлы в `deploy/`, повторите `sudo ./deploy/install-service.sh`.

## 9. GPIO (управление замком, `MANAGE_DOOR=true`)

Запись в `/sys/class/gpio` обычно доступна только root. Варианты:

- запускать сервер от root: `sudo ./deploy/install-service.sh --user root`;
- или выдать права группе `gpio` правилом udev, если система этого не делает сама (в Armbian и Raspberry Pi OS
  группа `gpio` часто уже есть). Тогда сервер остаётся под обычным пользователем.

Установщик предупреждает, если `MANAGE_DOOR=true`, а сервер запускается не от root.

## 10. Если сервис не запускается

```sh
systemctl status server-myhome
journalctl -u server-myhome -n 100 --no-pager
```

| Сообщение | Причина и что делать |
|---|---|
| `status=78`, строки `[startup] ✖` | ошибка настройки: нет `conf.env` (ни в рабочей папке, ни в папке сервера), пустой `DATA_DIR`, есть `users.enc` без `auth.key`, нет прав на `data/` или `.configData/`. Под строками — команды, которые нужно выполнить. После исправления: `sudo systemctl restart server-myhome`. С кодом 78 systemd сервер не перезапускает (`RestartPreventExitStatus=78`) |
| строки `[startup] ⚠` | сервер запущен, но что-то включено без настройки (Modbus без устройств, Telegram без токена, нет `JWT_SECRET`…); команды — там же |
| `ошибка userStore: … не расшифровывается ключом` | `users.enc` и `auth.key` из разных установок — верните пару из одной резервной копии (INSTALL.md, раздел 12) |
| `Dependency failed for MyHome server`, `… .mount` в `systemctl status` | не смонтирован каталог сервера или `/video` (`RequiresMountsFor`): `findmnt /serve /video`, строка диска в `/etc/fstab` ([serve-disk.md](serve-disk.md)); после монтирования — `sudo systemctl start server-myhome` |
| `status=203/EXEC` | не найден `node` по пути из unit-файла (Node переустановлен или обновлён через nvm) — повторите установку |
| `status=217/USER` | пользователя из unit-файла нет — повторите установку с `--user` |
| `status=200/CHDIR` | каталог сервера перемещён или удалён — повторите установку из нового каталога |
| `EACCES` / `permission denied` на `conf.env`, `.configData`, `data` | файлы принадлежат другому пользователю: `sudo chown -R <пользователь> /opt/myhome/server` |
| `EADDRINUSE` | порт занят (например, сервер запущен вручную в терминале) — остановите ручной запуск |
| `Cannot find module` | не установлены зависимости: `npm ci --omit=dev` в каталоге сервера |
| сервис перезапускается каждые несколько секунд | ошибка при старте — первые строки после `Started MyHome server` в `journalctl -u server-myhome` |

## 11. Удаление

```sh
sudo ./deploy/install-service.sh --uninstall
```

Останавливает сервер и проверку, удаляет unit-файлы. Код сервера, `conf.env`, данные и настройки журнала
не удаляются.
