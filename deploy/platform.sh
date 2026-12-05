#!/usr/bin/env bash
# Starts, stops and checks the whole platform on this machine (Linux, macOS).
#
#   deploy/platform.sh start            # database, Redis, API, admin API, live feed, proxy, camera
#   deploy/platform.sh start --funnel   # also publish the API, live feed and camera with Tailscale Funnel
#   deploy/platform.sh status
#   deploy/platform.sh stop
#
# Settings come from deploy/platform.env (copy platform.env.example). Logs go to .run/platform/logs.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$REPO/.run/platform"
LOGS="$STATE/logs"
PIDS="$STATE/pids.txt"
ENV_FILE="${ARENA_ENV_FILE:-$REPO/deploy/platform.env}"
CMD="${1:-status}"
FUNNEL=0
[[ "${2:-}" == "--funnel" ]] && FUNNEL=1

load_env() {
  [[ -f "$ENV_FILE" ]] || { echo "No settings yet: copy deploy/platform.env.example to deploy/platform.env"; exit 1; }
  set -a; # shellcheck disable=SC1090
  source <(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$ENV_FILE"); set +a
  export PYTHONUNBUFFERED=1
}

up() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

services() {
  local py="${ARENA_PYTHON:-python3}"
  echo "api|8000|$REPO|$py -m uvicorn arena.api.app:public_app --host 127.0.0.1 --port 8000"
  echo "admin|8001|$REPO|$py -m uvicorn arena.api.app:admin_app --host 127.0.0.1 --port 8001"
  echo "gateway|8002|$REPO|$py -m uvicorn arena.gateway.app:gateway_app --host 127.0.0.1 --port 8002"
  echo "proxy|8003|$REPO|$py -m uvicorn arena.proxy.app:proxy_app --host 127.0.0.1 --port 8003"
  echo "camera|8004|$REPO/arena/spectator|node camera.js"
  if [[ "${ARENA_SEALED:-0}" == "1" ]]; then echo "smoke-worker|0|$REPO|$py -m arena.runner.smoke_agent --worker"; fi
}

status() {
  [[ -f "$ENV_FILE" ]] && load_env
  while IFS='|' read -r name port _ _; do
    [[ "$port" == "0" ]] && continue
    if up "$port"; then printf "  %-13s %-6s up\n" "$name" "$port"; else printf "  %-13s %-6s DOWN\n" "$name" "$port"; fi
  done < <(services)
  if command -v tailscale >/dev/null; then
    dns="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null || true)"
    if [[ -n "$dns" ]]; then
      echo; echo "Public addresses (when Funnel is on):"
      echo "  NEXT_PUBLIC_API_URL     = https://$dns"
      echo "  NEXT_PUBLIC_GATEWAY_URL = https://$dns:8443"
      echo "  NEXT_PUBLIC_GATEWAY_WS  = wss://$dns:8443"
      echo "  ARENA_CAMERA_URL        = https://$dns:10000"
    fi
  fi
  echo "Logs: $LOGS"
}

start() {
  load_env
  [[ -n "${ARENA_ADMIN_TOKEN:-}" && "$ARENA_ADMIN_TOKEN" != change-me* ]] || { echo "Set ARENA_ADMIN_TOKEN in deploy/platform.env"; exit 1; }
  if [[ $FUNNEL == 1 && "${ARENA_DEV_AUTH:-0}" == "1" ]]; then echo "ARENA_DEV_AUTH=1 lets anyone sign in as anyone: set it to 0 first"; exit 1; fi
  mkdir -p "$LOGS"; touch "$PIDS"
  if [[ "${ARENA_USE_COMPOSE:-1}" != "0" ]]; then
    echo "Database and Redis (Docker)..."
    (cd "$REPO" && docker compose --profile platform up -d --wait postgres redis >/dev/null)
  fi
  [[ -d "$REPO/arena/spectator/node_modules" ]] || (cd "$REPO/arena/spectator" && npm ci --no-audit --no-fund >/dev/null)
  while IFS='|' read -r name port dir cmd; do
    if [[ "$port" != "0" ]] && up "$port"; then printf "  %-13s already running on %s\n" "$name" "$port"; continue; fi
    (cd "$dir" && nohup $cmd >"$LOGS/$name.log" 2>&1 & echo "$name $!" >>"$PIDS")
    printf "  %-13s started\n" "$name"
  done < <(services)
  curl -fsS -m 3 http://127.0.0.1:11434/api/version >/dev/null 2>&1 || echo "Note: Ollama is not running (ollama serve)."
  if [[ $FUNNEL == 1 ]]; then
    tailscale funnel --bg 8000 >/dev/null; tailscale funnel --bg --https=8443 8002 >/dev/null
    tailscale funnel --bg --https=10000 8004 >/dev/null
  fi
  sleep 6; status
}

stop() {
  if [[ -f "$PIDS" ]]; then
    while read -r name pid; do kill "$pid" 2>/dev/null && echo "  stopped $name" || true; done <"$PIDS"
    rm -f "$PIDS"
  fi
  [[ $FUNNEL == 1 ]] && tailscale funnel reset >/dev/null && echo "  Funnel off"
  echo "Database and Redis keep running (docker compose --profile platform stop, to stop them)."
}

case "$CMD" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  restart) stop; start ;;
  *) echo "usage: $0 start|stop|status|restart [--funnel]"; exit 2 ;;
esac
