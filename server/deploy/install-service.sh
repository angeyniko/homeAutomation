#!/bin/sh
# deploy/install-service.sh — установка сервера MyHome как сервиса systemd.
# Описание — docs/systemd.md. Запуск из каталога сервера:
#   sudo ./deploy/install-service.sh                 # установить и запустить
#   sudo ./deploy/install-service.sh --dry-run       # только показать, что будет установлено
#   sudo ./deploy/install-service.sh --uninstall     # остановить и удалить unit-файлы
#
# Параметры (необязательные):
#   --user ИМЯ            от чьего имени работает сервер (по умолчанию — владелец каталога сервера)
#   --heap-mb N           потолок кучи V8, МБ (по умолчанию по объёму RAM: ≤1 ГБ → 256, ≤2 ГБ → 512, больше → 1024)
#   --memory-max VALUE    MemoryMax для сервиса вместе с ffmpeg (по умолчанию 75% RAM; infinity — без ограничения)
#   --journal-max VALUE   максимальный размер журнала systemd (по умолчанию 200M)
#   --no-healthcheck      не устанавливать проверку /health по таймеру
#   --no-journald         не менять настройки журнала systemd
#   --no-start            установить, но не запускать
set -eu

APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
DEPLOY="$APP_DIR/deploy"
UNIT_DIR=/etc/systemd/system
JOURNALD_DIR=/etc/systemd/journald.conf.d

RUN_USER=""
HEAP_MB=""
MEMORY_MAX=""
JOURNAL_MAX="200M"
HEALTHCHECK=1
JOURNALD=1
START=1
DRY_RUN=0
UNINSTALL=0

die() { echo "ОШИБКА: $*" >&2; exit 1; }
warn() { echo "ВНИМАНИЕ: $*" >&2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --user) RUN_USER="$2"; shift 2 ;;
    --heap-mb) HEAP_MB="$2"; shift 2 ;;
    --memory-max) MEMORY_MAX="$2"; shift 2 ;;
    --journal-max) JOURNAL_MAX="$2"; shift 2 ;;
    --no-healthcheck) HEALTHCHECK=0; shift ;;
    --no-journald) JOURNALD=0; shift ;;
    --no-start) START=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "неизвестный параметр: $1 (см. --help)" ;;
  esac
done

if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  die "нужны права root: sudo $0 $*"
fi

# ── Удаление ────────────────────────────────────────────────────────────
if [ "$UNINSTALL" -eq 1 ]; then
  systemctl disable --now myhome-healthcheck.timer 2>/dev/null || true
  systemctl disable --now server-myhome.service myhome-server.service 2>/dev/null || true
  rm -f "$UNIT_DIR/server-myhome.service" "$UNIT_DIR/myhome-server.service" "$UNIT_DIR/myhome-healthcheck.service" \
        "$UNIT_DIR/myhome-healthcheck.timer" /run/myhome-healthcheck.fails
  systemctl daemon-reload
  echo "Сервис server-myhome удалён. Настройки журнала ($JOURNALD_DIR/myhome.conf) оставлены; удалить вручную при необходимости."
  exit 0
fi

# ── Проверки окружения ──────────────────────────────────────────────────
[ -f "$APP_DIR/serverapp.js" ] || die "не найден $APP_DIR/serverapp.js"
NODE=$(command -v node || true)
[ -n "$NODE" ] || die "node не найден в PATH. Установите Node.js >= 20 (docs/systemd.md, раздел «Требования»)"
NODE_MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
[ "$NODE_MAJOR" -ge 20 ] || die "нужен Node.js >= 20, найден $("$NODE" -v) ($NODE)"
case "$NODE" in
  /home/*|/root/*) warn "node установлен в домашнем каталоге ($NODE) — например, через nvm. Сервис будет работать, но после смены версии в nvm переустановите сервис." ;;
esac
[ -d "$APP_DIR/node_modules" ] || die "нет $APP_DIR/node_modules — выполните в каталоге сервера: npm ci --omit=dev (или pnpm install --prod)"
[ -f "$APP_DIR/conf.env" ] || warn "нет $APP_DIR/conf.env — сервер запустится с настройками по умолчанию (образец: conf_example)"
command -v curl >/dev/null || { [ "$HEALTHCHECK" -eq 0 ] || die "для проверки /health нужен curl (apt install curl) или параметр --no-healthcheck"; }

# Значение параметра из conf.env (без кавычек и комментария)
conf_value() {
  [ -f "$APP_DIR/conf.env" ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$APP_DIR/conf.env" | tail -1 \
    | sed -e 's/[[:space:]]*#.*$//' -e "s/^['\"]//" -e "s/['\"]\$//"
}

SERVER_PORT=$(conf_value SERVER_PORT); SERVER_PORT=${SERVER_PORT:-3010}

# Без постоянного JWT_SECRET сервер создаёт временный при каждом старте: после любого
# перезапуска (в том числе автоматического) все пользователи приложения выходят из системы
JWT_SECRET_VALUE=$(conf_value JWT_SECRET)
if [ "${#JWT_SECRET_VALUE}" -lt 32 ]; then
  warn "в conf.env нет JWT_SECRET длиной >= 32 символов: после каждого перезапуска сервиса пользователи будут выходить из приложения. Задайте: JWT_SECRET=\$(openssl rand -hex 32)"
fi

# Пользователь: по умолчанию — владелец каталога сервера (у него права на conf.env, данные, логи)
[ -n "$RUN_USER" ] || RUN_USER=$(stat -c %U "$APP_DIR")
id "$RUN_USER" >/dev/null 2>&1 || die "пользователь $RUN_USER не существует"
RUN_GROUP=$(id -gn "$RUN_USER")

# Дополнительные группы: dialout — RS-485 (Modbus RTU), gpio и video — если есть в системе
SUPP=""
for g in dialout gpio video; do
  getent group "$g" >/dev/null 2>&1 && SUPP="$SUPP $g"
done
SUPP=$(echo "$SUPP" | sed 's/^ //')
if [ -n "$SUPP" ] && [ "$RUN_USER" != "root" ]; then SUPP_LINE="SupplementaryGroups=$SUPP"; else SUPP_LINE="# SupplementaryGroups= (не нужно)"; fi

MANAGE_DOOR=$(conf_value MANAGE_DOOR | tr 'A-Z' 'a-z')
if [ "$MANAGE_DOOR" = "true" ] && [ "$RUN_USER" != "root" ]; then
  warn "MANAGE_DOOR=true: запись в /sys/class/gpio обычно доступна только root. Либо --user root, либо правило udev для группы gpio (docs/systemd.md, раздел «GPIO»)."
fi

# Лимиты памяти по объёму RAM
RAM_MB=$(awk '/^MemTotal:/ { printf "%d", $2 / 1024 }' /proc/meminfo)
if [ -z "$HEAP_MB" ]; then
  if [ "$RAM_MB" -le 1100 ]; then HEAP_MB=256; elif [ "$RAM_MB" -le 2200 ]; then HEAP_MB=512; else HEAP_MB=1024; fi
fi
[ -n "$MEMORY_MAX" ] || MEMORY_MAX="$(( RAM_MB * 75 / 100 ))M"

fill() {
  sed -e "s|@@APP_DIR@@|$APP_DIR|g" -e "s|@@USER@@|$RUN_USER|g" -e "s|@@GROUP@@|$RUN_GROUP|g" \
      -e "s|@@NODE@@|$NODE|g" -e "s|@@MAX_OLD_SPACE_MB@@|$HEAP_MB|g" -e "s|@@MEMORY_MAX@@|$MEMORY_MAX|g" \
      -e "s|@@SUPPLEMENTARY_GROUPS@@|$SUPP_LINE|g" -e "s|@@SERVER_PORT@@|$SERVER_PORT|g" \
      -e "s|@@JOURNAL_MAX@@|$JOURNAL_MAX|g" "$1"
}

echo "Каталог сервера:  $APP_DIR"
echo "Пользователь:     $RUN_USER ($RUN_GROUP${SUPP:+; доп. группы: $SUPP})"
echo "Node.js:          $NODE ($("$NODE" -v))"
echo "Память:           RAM $RAM_MB МБ → куча V8 до $HEAP_MB МБ, MemoryMax=$MEMORY_MAX"
echo "Проверка /health: $( [ "$HEALTHCHECK" -eq 1 ] && echo "раз в минуту, http://127.0.0.1:$SERVER_PORT/health" || echo выключена)"

if [ "$DRY_RUN" -eq 1 ]; then
  echo; echo "──── $UNIT_DIR/server-myhome.service"; fill "$DEPLOY/server-myhome.service"
  if [ "$HEALTHCHECK" -eq 1 ]; then
    echo; echo "──── $UNIT_DIR/myhome-healthcheck.service"; fill "$DEPLOY/myhome-healthcheck.service"
    echo; echo "──── $UNIT_DIR/myhome-healthcheck.timer"; cat "$DEPLOY/myhome-healthcheck.timer"
  fi
  [ "$JOURNALD" -eq 1 ] && { echo; echo "──── $JOURNALD_DIR/myhome.conf"; fill "$DEPLOY/journald-myhome.conf"; }
  exit 0
fi

# ── Установка ───────────────────────────────────────────────────────────
# Прежнее имя сервиса (до 0.0.3.8) — myhome-server: останавливаем и удаляем, чтобы не было двух серверов
if [ -f "$UNIT_DIR/myhome-server.service" ]; then
  systemctl disable --now myhome-server.service 2>/dev/null || true
  rm -f "$UNIT_DIR/myhome-server.service"
  # Дополнения из systemctl edit переносим под новое имя
  if [ -d "$UNIT_DIR/myhome-server.service.d" ] && [ ! -e "$UNIT_DIR/server-myhome.service.d" ]; then
    mv "$UNIT_DIR/myhome-server.service.d" "$UNIT_DIR/server-myhome.service.d"
    echo "Дополнения systemctl edit перенесены: $UNIT_DIR/server-myhome.service.d"
  fi
  echo "Прежний сервис myhome-server остановлен и удалён (новое имя — server-myhome)."
fi
fill "$DEPLOY/server-myhome.service" > "$UNIT_DIR/server-myhome.service"
if [ "$HEALTHCHECK" -eq 1 ]; then
  fill "$DEPLOY/myhome-healthcheck.service" > "$UNIT_DIR/myhome-healthcheck.service"
  cp "$DEPLOY/myhome-healthcheck.timer" "$UNIT_DIR/myhome-healthcheck.timer"
fi
if [ "$JOURNALD" -eq 1 ]; then
  mkdir -p "$JOURNALD_DIR"
  fill "$DEPLOY/journald-myhome.conf" > "$JOURNALD_DIR/myhome.conf"
  systemctl restart systemd-journald
fi
systemctl daemon-reload
systemctl enable server-myhome.service >/dev/null
[ "$HEALTHCHECK" -eq 1 ] && systemctl enable myhome-healthcheck.timer >/dev/null

if [ "$START" -eq 1 ]; then
  systemctl restart server-myhome.service
  [ "$HEALTHCHECK" -eq 1 ] && systemctl restart myhome-healthcheck.timer
  sleep 3
  systemctl --no-pager --lines=0 status server-myhome.service || true
fi
echo
echo "Готово. Журнал: journalctl -u server-myhome -f   Состояние: curl -s http://127.0.0.1:$SERVER_PORT/health"
