#!/usr/bin/env bash
# Starts, stops and checks the whole platform on this machine (Linux, macOS).
#
#   deploy/platform.sh start            # database, Redis, API, admin API, live feed, proxy, camera
#   deploy/platform.sh start --funnel   # also publish the API, live feed and camera with Tailscale Funnel
#   deploy/platform.sh start --private  # the website too, for friends on your tailnet only (tailscale serve)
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
PRIVATE=0
[[ "${2:-}" == "--funnel" ]] && FUNNEL=1
[[ "${2:-}" == "--private" ]] && PRIVATE=1
# private mode ports, all behind `tailscale serve` (tailnet only)
P_WEB=443; P_API=8443; P_GATEWAY=9443; P_CAMERA=10443

tailnet() { # prints "<dns name> <100.x address>"
  tailscale status --json | python3 -c 'import json,sys;s=json.load(sys.stdin)["Self"];print(s["DNSName"].rstrip("."), next(i for i in s["TailscaleIPs"] if i.startswith("100.")))'
}

private_site() {
  local dns ip want stamp="$STATE/web-build.txt"
  read -r dns ip < <(tailnet) || { echo "Tailscale is not running or not signed in (tailscale up)"; exit 1; }
  export ARENA_CAMERA_URL="https://$dns:$P_CAMERA"
  if [[ -z "${ARENA_CORS_ORIGINS:-}" || "$ARENA_CORS_ORIGINS" == "*" ]]; then export ARENA_CORS_ORIGINS="https://$dns"
  else export ARENA_CORS_ORIGINS="$ARENA_CORS_ORIGINS,https://$dns"; fi
  [[ -z "${ARENA_MC_BIND:-}" || "$ARENA_MC_BIND" == "127.0.0.1" ]] && export ARENA_MC_BIND="$ip"
  [[ -z "${ARENA_PUBLIC_MC_HOST:-}" || "$ARENA_PUBLIC_MC_HOST" == "127.0.0.1" ]] && export ARENA_PUBLIC_MC_HOST="$ip"
  want="https://$dns:$P_API|https://$dns:$P_GATEWAY|${NEXT_PUBLIC_GITHUB_CLIENT_ID:-}"
  if [[ -f "$REPO/web/.next/BUILD_ID" && -f "$stamp" && "$(cat "$stamp")" == "$want" ]]; then return; fi
  if up 3000; then echo "Something is already on port 3000 (a dev website?). Stop it first."; exit 1; fi
  echo "Building the website for your tailnet (a minute or two)..."
  [[ -d "$REPO/web/node_modules" ]] || (cd "$REPO/web" && npm ci --no-audit --no-fund >/dev/null)
  (cd "$REPO/web" && NEXT_PUBLIC_API_URL="https://$dns:$P_API" NEXT_PUBLIC_GATEWAY_URL="https://$dns:$P_GATEWAY"     NEXT_PUBLIC_GATEWAY_WS="wss://$dns:$P_GATEWAY" npx next build >"$LOGS/web-build.log" 2>&1)     || { echo "The website build failed: see $LOGS/web-build.log"; exit 1; }
  echo "$want" >"$stamp"
}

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
  if [[ $PRIVATE == 1 ]]; then echo "website|3000|$REPO/web|npx next start -p 3000 -H 127.0.0.1"; fi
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
  if [[ $FUNNEL == 1 && $PRIVATE == 1 ]]; then echo "Pick one: --private or --funnel"; exit 1; fi
  mkdir -p "$LOGS"; touch "$PIDS"
  [[ $PRIVATE == 1 ]] && private_site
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
  if [[ $PRIVATE == 1 ]]; then
    for pair in "$P_WEB:3000" "$P_API:8000" "$P_GATEWAY:8002" "$P_CAMERA:8004"; do
      # tailscale serve waits forever while Serve is not yet enabled on the tailnet: show its link instead
      local tmo=(); command -v timeout >/dev/null && tmo=(timeout 20)
      if ! "${tmo[@]}" tailscale serve --bg --https="${pair%%:*}" "${pair##*:}" >"$STATE/tailscale-serve.txt" 2>&1; then
        echo; echo "Tailscale Serve needs to be switched on for your tailnet (once). Approve it, then start again:"
        cat "$STATE/tailscale-serve.txt"; exit 1
      fi
    done
  fi
  sleep 6; status
  if [[ $PRIVATE == 1 ]]; then
    read -r dns _ < <(tailnet)
    echo; echo "Send your friends this link:  https://$dns/play"
    echo "It only works for people on your tailnet: share this machine with them in Tailscale (Machines > Share)."
  fi
}

stop() {
  if [[ -f "$PIDS" ]]; then
    while read -r name pid; do kill "$pid" 2>/dev/null && echo "  stopped $name" || true; done <"$PIDS"
    rm -f "$PIDS"
  fi
  [[ $FUNNEL == 1 ]] && tailscale funnel reset >/dev/null && echo "  Funnel off"
  if [[ $PRIVATE == 1 ]]; then # only our own ports: anything else you serve stays as it is
    for p in $P_WEB $P_API $P_GATEWAY $P_CAMERA; do tailscale serve --https=$p off >/dev/null 2>&1 || true; done
    echo "  tailnet site off"
  fi
  echo "Database and Redis keep running (docker compose --profile platform stop, to stop them)."
}

case "$CMD" in
  start) start ;;
  stop) stop ;;
  status) status ;;
  restart) stop; start ;;
  *) echo "usage: $0 start|stop|status|restart [--funnel|--private]"; exit 2 ;;
esac
