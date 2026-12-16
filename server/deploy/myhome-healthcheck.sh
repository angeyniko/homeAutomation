#!/bin/sh
# deploy/myhome-healthcheck.sh — проверка «жив, но не отвечает».
# Запускается таймером myhome-healthcheck.timer раз в минуту. Запрашивает GET /health сервера;
# после FAILS_BEFORE_RESTART неудач подряд перезапускает сервис (systemctl restart).
# Restart=always в основном unit-файле срабатывает только когда процесс завершился, а зависший
# процесс жив — поэтому нужна отдельная проверка. Описание — docs/systemd.md.
#
# Переменные (задаются в myhome-healthcheck.service):
#   HEALTH_URL            — адрес проверки (по умолчанию http://127.0.0.1:3010/health)
#   HEALTH_TIMEOUT_S      — сколько ждать ответа (по умолчанию 10 с)
#   FAILS_BEFORE_RESTART  — сколько неудач подряд до перезапуска (по умолчанию 3)
#   SERVICE               — имя сервиса (по умолчанию myhome-server.service)
#   STARTUP_GRACE_S       — не проверять первые N секунд после старта сервиса (по умолчанию 60)

HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3010/health}"
HEALTH_TIMEOUT_S="${HEALTH_TIMEOUT_S:-10}"
FAILS_BEFORE_RESTART="${FAILS_BEFORE_RESTART:-3}"
SERVICE="${SERVICE:-myhome-server.service}"
STARTUP_GRACE_S="${STARTUP_GRACE_S:-60}"
STATE="/run/myhome-healthcheck.fails"

# Сервис остановлен намеренно (или ещё не запущен) — не вмешиваемся
if ! systemctl is-active --quiet "$SERVICE"; then
  rm -f "$STATE"
  exit 0
fi

# Сразу после старта сервер ещё поднимает сервисы — не считаем это зависанием
since_us=$(systemctl show -p ActiveEnterTimestampMonotonic --value "$SERVICE")
now_us=$(awk '{ printf "%d", $1 * 1000000 }' /proc/uptime)
if [ -n "$since_us" ] && [ "$since_us" -gt 0 ] && [ $(( (now_us - since_us) / 1000000 )) -lt "$STARTUP_GRACE_S" ]; then
  exit 0
fi

if curl -fsS --max-time "$HEALTH_TIMEOUT_S" -o /dev/null "$HEALTH_URL"; then
  if [ -f "$STATE" ]; then
    echo "сервер снова отвечает (неудач подряд было: $(cat "$STATE"))"
    rm -f "$STATE"
  fi
  exit 0
fi

fails=$(( $(cat "$STATE" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$STATE"
echo "нет ответа от $HEALTH_URL за ${HEALTH_TIMEOUT_S} с (неудач подряд: $fails из $FAILS_BEFORE_RESTART)"

if [ "$fails" -ge "$FAILS_BEFORE_RESTART" ]; then
  echo "сервер не отвечает — перезапускаем $SERVICE"
  rm -f "$STATE"
  systemctl restart "$SERVICE"
fi
exit 0
