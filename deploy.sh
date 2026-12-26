#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

# RustDesk Web Client — Docker One-Click Deployment Script
# Usage:
#   ./deploy.sh
#   ./deploy.sh --port 21120 --token "your-secret-token"
#   HOST_PORT=28080 ./deploy.sh

ENV_FILE=".env.docker"
USER_PORT_EXPLICIT=0
USER_TOKEN_EXPLICIT=0

print_usage() {
  cat <<'EOF'
Usage: ./deploy.sh [options]

Options:
  -p, --port <PORT>      Host port to bind (default: 21120; auto-increments if occupied)
  -b, --bind <IP>        Host interface IP to bind (default: 127.0.0.1)
  -t, --token <TOKEN>    Gateway access token (required on first deploy unless configured)
  -n, --name <NAME>      Docker container name (default: rustdesk-web-client)
  -h, --help             Show this help message

Precedence: command-line options > exported variables > .env.docker > .env > defaults.
Successful deployments save the bind address, port, container name and token in .env.docker.
EOF
}

DEFAULT_PORT="${HOST_PORT:-}"
HOST_BIND="${HOST_BIND:-}"
GATEWAY_TOKEN="${RUSTDESK_GATEWAY_TOKEN:-}"
CONTAINER_NAME="${CONTAINER_NAME:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -p|--port|-b|--bind|-t|--token|-n|--name)
      if [[ -z "${2:-}" ]]; then
        echo "[ERROR] Missing value for $1" >&2
        print_usage
        exit 1
      fi
      ;;
  esac
  case "$1" in
    -p|--port)
      DEFAULT_PORT="$2"
      USER_PORT_EXPLICIT=1
      shift 2
      ;;
    -b|--bind)
      HOST_BIND="$2"
      shift 2
      ;;
    -t|--token)
      GATEWAY_TOKEN="$2"
      USER_TOKEN_EXPLICIT=1
      shift 2
      ;;
    -n|--name)
      CONTAINER_NAME="$2"
      shift 2
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      print_usage
      exit 1
      ;;
  esac
done

# Only read the four deployment settings as data. Never source a dotenv file.
env_files=(/dev/null)
for file in .env "$ENV_FILE"; do
  if [[ -e "$file" ]]; then
    if [[ ! -f "$file" || ! -r "$file" ]]; then
      echo "[ERROR] Cannot read $file as a regular file." >&2
      exit 1
    fi
    env_files+=("$file")
  fi
done

read_deploy_setting() {
  awk -v key="$1" -v fallback="${2:-}" '
    sub("^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*=[[:space:]]*", "") {
      sub(/\r$/, "")
      value = $0
    }
    END {
      # Preserve token quoting, escaping and interpolation for Compose.
      if (key != "RUSTDESK_GATEWAY_TOKEN") {
        sub(/[[:space:]]+#.*/, "", value)
        sub(/[[:space:]]+$/, "", value)
        if (value ~ /^".*"$/ || value ~ /^\047.*\047$/) value = substr(value, 2, length(value) - 2)
      }
      print (value == "" ? fallback : value)
    }
  ' "${env_files[@]}"
}

DEFAULT_PORT="${DEFAULT_PORT:-$(read_deploy_setting HOST_PORT 21120)}"
HOST_BIND="${HOST_BIND:-$(read_deploy_setting HOST_BIND 127.0.0.1)}"
CONTAINER_NAME="${CONTAINER_NAME:-$(read_deploy_setting CONTAINER_NAME rustdesk-web-client)}"

if ! [[ "$DEFAULT_PORT" =~ ^[0-9]{1,5}$ ]] || (( 10#$DEFAULT_PORT < 1 || 10#$DEFAULT_PORT > 65535 )); then
  echo "[ERROR] Invalid host port. Expected a number between 1 and 65535." >&2
  exit 1
fi
DEFAULT_PORT=$((10#$DEFAULT_PORT))
if [[ ! "$HOST_BIND" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ && ! "$HOST_BIND" =~ ^\[?[[:xdigit:]]*:[[:xdigit:]]*:[[:xdigit:]:.]*\]?$ ]]; then
  echo "[ERROR] Invalid host bind address. Use a literal IP address." >&2
  exit 1
fi
if [[ ! "$CONTAINER_NAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]; then
  echo "[ERROR] Invalid container name." >&2
  exit 1
fi

quote_env_value() {
  local value="$1"
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  value=${value//\$/\$\$}
  value=${value//$'\n'/\\n}
  value=${value//$'\r'/\\r}
  printf '"%s"' "$value"
}

token_value="$GATEWAY_TOKEN"
if [[ "$USER_TOKEN_EXPLICIT" == 1 || -n "$GATEWAY_TOKEN" ]]; then
  token_line="RUSTDESK_GATEWAY_TOKEN=$(quote_env_value "$GATEWAY_TOKEN")"
else
  token_value="$(read_deploy_setting RUSTDESK_GATEWAY_TOKEN)"
  token_line="RUSTDESK_GATEWAY_TOKEN=$token_value"
fi
if (shopt -s nocasematch; invalid="^[[:space:]\"']*(MY_GATEWAY_TOKEN|YOUR_GATEWAY_TOKEN|CHANGE_ME|PLACEHOLDER)?[[:space:]\"']*$"; [[ "$token_value" =~ $invalid ]]); then
  echo "[ERROR] Set RUSTDESK_GATEWAY_TOKEN or pass --token before starting production." >&2
  exit 1
fi

# Check Docker & Compose availability
if ! command -v docker >/dev/null 2>&1; then
  echo "[ERROR] Docker is not installed. Please install Docker first: https://docs.docker.com/get-docker/" >&2
  exit 1
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD=(docker-compose)
else
  echo "[ERROR] Docker Compose plugin is not available." >&2
  exit 1
fi

# Docker can publish ports without a host listener. Read its mappings first
# so the host scan can ignore only this container's existing TCP bindings.
list_bindings() {
  docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null || true
  if command -v ss >/dev/null 2>&1; then
    ss -H -ltn 2>/dev/null | awk '{print $4}' || true
  elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP -sTCP:LISTEN -Fn 2>/dev/null | sed -n 's/^n//p' || true
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | awk '{print $4}' || true
  fi
}

busy_ports="$(list_bindings | awk -v bind="$HOST_BIND" -v name="$CONTAINER_NAME" '
  function normalize(addr) {
    gsub(/[][]/, "", addr)
    sub(/%.*/, "", addr)
    return tolower(addr)
  }
  function check(endpoint, ours, addr, port) {
    if (endpoint !~ /:[0-9]+$/) return
    port = addr = endpoint
    sub(/^.*:/, "", port)
    sub(/:[0-9]+$/, "", addr)
    addr = normalize(addr)
    if (ours) { own[addr,port] = 1; return }
    if ((addr,port) in own) return
    if (addr == "*" && (("0.0.0.0",port) in own || ("::",port) in own)) return
    if (addr == bind || addr == "*" || addr == "::" || bind == "::" ||
        ((addr == "0.0.0.0" || bind == "0.0.0.0") && !index(addr bind, ":"))) print port
  }
  BEGIN { bind = normalize(bind) }
  NF == 1 { check($1, 0); next }
  {
    for (i = 2; i <= NF; i++) {
      if ($i !~ /->[0-9]+\/tcp,?$/) continue
      split($i, mapping, "->")
      check(mapping[1], $1 == name && mapping[2] ~ /^3000\/tcp/)
    }
  }
')"

is_port_in_use() {
  local port="$1"
  # Keep the hbbs/hbbr reserved range clear on every interface.
  (( port >= 21114 && port <= 21119 )) || grep -qx "$port" <<< "$busy_ports"
}

SELECTED_PORT="$DEFAULT_PORT"
if is_port_in_use "$SELECTED_PORT"; then
  if (( SELECTED_PORT >= 21114 && SELECTED_PORT <= 21119 )); then
    echo "[WARN] Port ${SELECTED_PORT} belongs to RustDesk hbbs/hbbr (21114-21119)."
  else
    echo "[WARN] Port ${SELECTED_PORT} is already in use on this host."
  fi

  if (( USER_PORT_EXPLICIT == 1 )); then
    echo "[INFO] Searching for the next available port automatically..."
  fi

  candidate=$(( SELECTED_PORT < 21120 ? 21120 : SELECTED_PORT + 1 ))
  found=0
  for (( i = 0; i < 100; i++ )); do
    if (( candidate > 65535 )); then
      break
    fi
    if ! is_port_in_use "$candidate"; then
      SELECTED_PORT="$candidate"
      found=1
      break
    fi
    candidate=$(( candidate + 1 ))
  done

  if (( found == 0 )); then
    echo "[ERROR] Could not find a free port automatically. Please specify one with --port <PORT>." >&2
    exit 1
  fi
  echo "[INFO] Automatically switched host port to ${SELECTED_PORT} to avoid conflict."
fi

# Retain custom settings in .env.docker. Keep .env settings in their own file
# so future edits take effect without copying unrelated secrets into the saved state.
other_settings() {
  awk '!/^[[:space:]]*(export[[:space:]]+)?(HOST_BIND|HOST_PORT|CONTAINER_NAME|RUSTDESK_GATEWAY_TOKEN)[[:space:]]*=/' "$1"
}

# Keep the last working configuration if Compose or the health check fails.
deployment_env="$(mktemp "${ENV_FILE}.XXXXXX")"
compose_env="$deployment_env"
trap 'rm -f -- "$deployment_env" "$compose_env"' EXIT
{
  if [[ -f "$ENV_FILE" ]]; then other_settings "$ENV_FILE"; fi
  printf 'HOST_BIND=%s\n' "$(quote_env_value "$HOST_BIND")"
  printf 'HOST_PORT=%s\n' "$SELECTED_PORT"
  printf 'CONTAINER_NAME=%s\n' "$(quote_env_value "$CONTAINER_NAME")"
  printf '%s\n' "$token_line"
} > "$deployment_env"

if [[ -f .env ]]; then
  # A single --env-file also works with legacy docker-compose.
  compose_env="$(mktemp "${ENV_FILE}.XXXXXX")"
  other_settings .env > "$compose_env"
  cat "$deployment_env" >> "$compose_env"
fi

url_host="$HOST_BIND"
if [[ "$HOST_BIND" == "0.0.0.0" || "$HOST_BIND" == "::" || "$HOST_BIND" == "[::]" ]]; then
  echo "[WARN] Publishing HTTP on all interfaces. Use --bind 127.0.0.1 for local access only." >&2
  if [[ "$HOST_BIND" == "0.0.0.0" ]]; then url_host=127.0.0.1; else url_host='[::1]'; fi
elif [[ "$HOST_BIND" == *:* && "$HOST_BIND" != \[* ]]; then
  url_host="[$HOST_BIND]"
fi
echo "[INFO] Building and starting ${CONTAINER_NAME} on ${HOST_BIND}:${SELECTED_PORT} -> container:3000 ..."
(
  export HOST_BIND HOST_PORT="$SELECTED_PORT" CONTAINER_NAME
  if [[ "$USER_TOKEN_EXPLICIT" == 1 || -n "$GATEWAY_TOKEN" ]]; then
    export RUSTDESK_GATEWAY_TOKEN="$GATEWAY_TOKEN"
  else
    unset RUSTDESK_GATEWAY_TOKEN
  fi
  "${COMPOSE_CMD[@]}" --env-file "$compose_env" up -d --build --remove-orphans
)

echo "[INFO] Waiting for gateway health check..."
healthy=0
for (( i = 1; i <= 40; i++ )); do
  container_health="$(docker inspect --format '{{.State.Health.Status}}' "$CONTAINER_NAME" 2>/dev/null || true)"
  if [[ "$container_health" == "healthy" ]]; then
    healthy=1
    break
  fi
  sleep 3
done

if (( healthy == 0 )); then
  echo "[ERROR] Gateway health check did not pass. Inspect docker logs for $CONTAINER_NAME." >&2
  exit 1
fi
mv -f -- "$deployment_env" "$ENV_FILE"

echo ""
echo "============================================================"
echo " RustDesk Web Client deployed successfully!"
echo " HTTP URL  : http://${url_host}:${SELECTED_PORT}"
echo " Container : ${CONTAINER_NAME} (internal port 3000)"
echo " Config    : ${ENV_FILE}"
echo " Note      : WebCodecs requires HTTPS when accessed via a"
echo "             remote IP/domain (put Nginx/Caddy TLS in front"
echo "             and forward WebSocket /ws upgrades)."
echo "============================================================"
