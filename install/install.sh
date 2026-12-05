#!/usr/bin/env bash
# Мастер установки сервера Sync.CMD одной командой на Linux VPS.
set -euo pipefail

DEFAULT_VERSION="0.9.0"
DEFAULT_CADDY_VERSION="2.11.4"

SYNCCMD_VERSION="${SYNCCMD_VERSION:-$DEFAULT_VERSION}"
CADDY_VERSION="${CADDY_VERSION:-$DEFAULT_CADDY_VERSION}"
INSTALL_DIR="${SYNCCMD_DIR:-/opt/sync-cmd}"
BACKUP_DIR="$INSTALL_DIR/backups"
ENV_FILE="$INSTALL_DIR/.env"
COMPOSE_FILE="$INSTALL_DIR/compose.yml"
BIN_PATH="${SYNCCMD_BIN:-/usr/local/bin/sync-cmd}"
REPO="AlexR4242/sync-cmd-public"
PASSWORD_ALPHABET='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'

NONINTERACTIVE="${SYNCCMD_NONINTERACTIVE:-0}"
TEST_MODE="${SYNCCMD_TEST:-0}"

OS_ID=""
OS_VERSION=""
OS_PRETTY=""
ARCH=""
PUBLIC_IP="${PUBLIC_IP:-}"
PUBLIC_IP6="${PUBLIC_IP6:-}"
MAX_DATA_GB="${MAX_DATA_GB:-}"
CLEANUP_DIR=""

cleanup() {
  if [[ -n "$CLEANUP_DIR" ]]; then
    rm -rf "$CLEANUP_DIR" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

die() {
  printf '\nОшибка: %s\n' "$*" >&2
  exit 1
}

compose() {
  docker compose -f "$COMPOSE_FILE" --project-directory "$INSTALL_DIR" "$@"
}

run_setup() {
  compose exec -T server node_modules/.bin/tsx packages/server/src/tools/setup.ts "$@"
}

require_tty() {
  if ! (: </dev/tty) 2>/dev/null; then
    die "нет интерактивного терминала (/dev/tty). Запустите через ssh -t или в режиме без вопросов (SYNCCMD_NONINTERACTIVE=1 SYNCCMD_DOMAIN=...)."
  fi
}

tty_read() {
  local prompt="$1" out=""
  read -r -p "$prompt" out </dev/tty || return 1
  printf '%s' "$out"
}

tty_read_secret() {
  local prompt="$1" out=""
  if ! IFS= read -r -s -p "$prompt" out </dev/tty; then
    printf '\n' >/dev/tty
    return 1
  fi
  printf '\n' >/dev/tty
  printf '%s' "$out"
}

generate_password() {
  local out="" chunk
  while (( ${#out} < 16 )); do
    chunk=$(head -c 256 /dev/urandom | LC_ALL=C tr -dc "$PASSWORD_ALPHABET" || true)
    out+="$chunk"
  done
  printf '%s\n' "${out:0:16}"
}

json_string_field() {
  local json="$1" key="$2"
  printf '%s\n' "$json" | awk -v k="\"$key\"" '
    !found && match($0, k "[ \t]*:[ \t]*\"[^\"]*\"") {
      s = substr($0, RSTART, RLENGTH)
      sub(/^[^:]*:[ \t]*"/, "", s)
      sub(/"$/, "", s)
      print s
      found = 1
    }
  '
}

json_is_configured() {
  printf '%s' "$1" | grep -qE '"configured"[[:space:]]*:[[:space:]]*true'
}

wait_healthz() {
  local limit="${1:-45}" i
  for (( i = 0; i < limit; i++ )); do
    if compose exec -T server node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

diagnose_caddy_logs() {
  local logs
  logs=$(compose logs --tail=80 caddy 2>&1 || true)
  printf '\n' >&2
  if printf '%s' "$logs" | grep -qiE 'rate.?limit|too many|acme:error:rateLimited|"status":[[:space:]]*429|HTTP[^0-9]*429'; then
    printf 'Похоже, исчерпан лимит Let'\''s Encrypt для этого домена — подождите час и попробуйте снова.\n' >&2
  elif printf '%s' "$logs" | grep -qiE '(^|[^a-zA-Z0-9])caa([^a-zA-Z0-9]|$)|forbids issuing'; then
    printf 'Выдаче сертификата мешает CAA-запись домена. Разрешите letsencrypt.org или удалите CAA-запись у регистратора.\n' >&2
  elif printf '%s' "$logs" | grep -qiE 'urn:ietf:params:acme:error|connection refused|timeout|no route|unauthorized|invalid'; then
    printf 'Проверка Let'\''s Encrypt не прошла. Частые причины: у провайдера закрыты порты 80 и 443 (откройте их в панели провайдера — «Файрвол», «Сеть» или «Группы безопасности») или DNS-запись ещё обновилась не везде.\n' >&2
  else
    printf 'Не удалось получить сертификат. Проверьте порты 80/443 у провайдера и DNS-запись.\n' >&2
  fi
  printf 'Подробности на сервере: sync-cmd logs caddy\n' >&2
}

fetch_asset() {
  local name="$1" dest="$2"
  if [[ -n "${SYNCCMD_SOURCE_DIR:-}" ]]; then
    [[ -f "$SYNCCMD_SOURCE_DIR/$name" ]] || die "файл $name не найден в $SYNCCMD_SOURCE_DIR"
    cp "$SYNCCMD_SOURCE_DIR/$name" "$dest"
    return 0
  fi
  local url="https://github.com/${REPO}/releases/download/${SYNCCMD_VERSION}/${name}"
  curl -fsSL --connect-timeout 15 --max-time 60 "$url" -o "$dest" || die "не удалось скачать $url. Проверьте, что с сервера доступен GitHub."
}

# --- шаг 1: проверки сервера -----------------------------------------------------------

check_root() {
  if [[ "$(id -u)" -ne 0 ]]; then
    die "запустите установщик от root: curl -fsSL https://github.com/${REPO}/releases/latest/download/install.sh | sudo bash"
  fi
}

check_os_and_arch() {
  [[ -r /etc/os-release ]] || die "не удалось определить операционную систему (/etc/os-release не найден)."
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-}"
  OS_VERSION="${VERSION_ID:-}"
  OS_PRETTY="${PRETTY_NAME:-$OS_ID $OS_VERSION}"

  case "$OS_ID:$OS_VERSION" in
    ubuntu:22.04|ubuntu:24.04|ubuntu:26.04|debian:12|debian:13) ;;
    *)
      die "система «${OS_PRETTY}» не поддерживается. Нужны Ubuntu 22.04/24.04/26.04 или Debian 12/13."
      ;;
  esac

  ARCH=$(uname -m)
  case "$ARCH" in
    x86_64|aarch64) ;;
    *)
      die "архитектура «${ARCH}» не поддерживается. Нужны x86_64 или arm64 (aarch64)."
      ;;
  esac
  printf '  ✓ %s, %s\n' "$OS_PRETTY" "$ARCH"
}

check_resources() {
  local mem_kb mem_mb mem_gb free_kb free_gb
  mem_kb=$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo)
  mem_mb=$(( mem_kb / 1024 ))
  mem_gb=$(awk -v m="$mem_mb" 'BEGIN { printf "%.1f", m / 1024 }')

  local target_dir="/opt"
  [[ -d "$target_dir" ]] || target_dir="/"
  free_kb=$(df -Pk "$target_dir" | awk 'NR==2 {print $4}')
  free_gb=$(( free_kb / 1048576 ))

  if (( mem_mb < 900 )); then
    printf '  ! Память %s МБ — меньше рекомендуемых 1 ГБ (сервер может работать медленно)\n' "$mem_mb"
  else
    printf '  ✓ Память %s ГБ\n' "$mem_gb"
  fi

  if (( free_gb < 5 )); then
    printf '  ! Свободно на диске %d ГБ — меньше рекомендуемых 5 ГБ\n' "$free_gb"
  else
    printf '  ✓ Свободно на диске %d ГБ\n' "$free_gb"
  fi

  if [[ -z "$MAX_DATA_GB" ]]; then
    # 80% свободного места, округлённо, минимум 1 ГБ.
    MAX_DATA_GB=$(( (free_gb * 80 + 50) / 100 ))
    if (( MAX_DATA_GB < 1 )); then MAX_DATA_GB=1; fi
  fi
}

check_ports() {
  command -v ss >/dev/null 2>&1 || return 0
  local busy_tcp busy_udp busy procs
  busy_tcp=$(ss -ltnp '( sport = :80 or sport = :443 )' 2>/dev/null | tail -n +2 || true)
  busy_udp=$(ss -lunp '( sport = :443 )' 2>/dev/null | tail -n +2 || true)
  busy="${busy_tcp}${busy_tcp:+$'\n'}${busy_udp}"
  busy=$(printf '%s\n' "$busy" | sed '/^[[:space:]]*$/d')
  if [[ -z "$busy" ]]; then
    printf '  ✓ Порты 80 и 443 свободны\n'
    return 0
  fi

  procs=$(printf '%s\n' "$busy" | grep -oE 'users:\(\("[^"]+"' | sed 's/users:(("//; s/"$//' | sort -u | tr '\n' ',' | sed 's/,$//; s/,/, /g' || true)
  printf '\n✗ Порты 80 или 443 уже заняты%s.\n' "${procs:+ ($procs)}" >&2
  printf '%s\n' "$busy" >&2
  cat >&2 <<'EOF'

Sync.CMD рассчитан на чистый сервер со свободными портами 80 и 443.
Заведите отдельный недорогой VPS — установка на чистый сервер занимает несколько минут
и не сломает работающие на этой машине сайты или VPN.
EOF
  exit 1
}

# --- шаг 2: Docker ---------------------------------------------------------------------

ensure_docker_running() {
  if [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now docker >/dev/null 2>&1 || true
  fi
  if ! docker info >/dev/null 2>&1; then
    die "демон Docker не запущен. Попробуйте «systemctl start docker» и запустите мастер снова."
  fi
}

ensure_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    ensure_docker_running
    printf 'Docker уже установлен … ✓\n'
    return 0
  fi

  printf 'Ставлю Docker …\n'
  local docker_ok=0
  CLEANUP_DIR=$(mktemp -d)
  if curl -fsSL --connect-timeout 15 --max-time 60 https://get.docker.com -o "$CLEANUP_DIR/get-docker.sh" \
    && sh "$CLEANUP_DIR/get-docker.sh"; then
    docker_ok=1
  fi
  rm -rf "$CLEANUP_DIR"
  CLEANUP_DIR=""

  if (( docker_ok == 0 )); then
    printf '  get.docker.com недоступен — ставлю из пакетов системы…\n'
    # Убираем недописанные источники Docker apt, иначе apt-get update снова упадёт на 403 с download.docker.com.
    rm -f /etc/apt/sources.list.d/docker.list /etc/apt/sources.list.d/docker.sources \
      /etc/apt/keyrings/docker.asc /etc/apt/keyrings/docker.gpg
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    if [[ "$OS_ID" == "ubuntu" ]]; then
      apt-get install -y -qq docker.io docker-compose-v2
    else
      apt-get install -y -qq docker.io
      local compose_arch="x86_64"
      [[ "$ARCH" == "aarch64" ]] && compose_arch="aarch64"
      mkdir -p /usr/local/lib/docker/cli-plugins
      curl -fsSL --connect-timeout 15 --max-time 120 \
        "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-${compose_arch}" \
        -o /usr/local/lib/docker/cli-plugins/docker-compose
      chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
    fi
  fi

  ensure_docker_running

  if ! docker compose version >/dev/null 2>&1; then
    die "Docker установился, но команда «docker compose» не работает. Проверьте установку Docker и запустите мастер снова."
  fi
  printf 'Docker … ✓\n'
}

# --- шаг 3: публичный IP ---------------------------------------------------------------

is_ipv4() {
  [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]
}

detect_public_ip() {
  if [[ "$TEST_MODE" == "1" ]]; then
    PUBLIC_IP="${PUBLIC_IP:-127.0.0.1}"
    PUBLIC_IP6="${PUBLIC_IP6:-::1}"
    return 0
  fi

  if [[ -z "$PUBLIC_IP" ]]; then
    local svc ip
    for svc in https://api.ipify.org https://ifconfig.me/ip https://icanhazip.com; do
      ip=$(curl -4 -fsS --max-time 5 "$svc" 2>/dev/null | tr -d '[:space:]' || true)
      if is_ipv4 "$ip"; then
        PUBLIC_IP="$ip"
        break
      fi
    done
  fi

  if [[ -z "$PUBLIC_IP" ]] && command -v ip >/dev/null 2>&1; then
    PUBLIC_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}' || true)
  fi

  if [[ -z "$PUBLIC_IP6" ]]; then
    local ip6
    ip6=$(curl -6 -fsS --max-time 3 https://api6.ipify.org 2>/dev/null | tr -d '[:space:]' || true)
    if [[ "$ip6" =~ ^[0-9a-fA-F:]+$ && "$ip6" == *:* ]]; then
      PUBLIC_IP6="$ip6"
    fi
  fi
}

# --- шаг 4: файлы, .env и ufw ----------------------------------------------------------

write_files() {
  printf 'Готовлю файлы в %s …\n' "$INSTALL_DIR"
  mkdir -p "$INSTALL_DIR" "$BACKUP_DIR"
  chmod 700 "$INSTALL_DIR" "$BACKUP_DIR"

  CLEANUP_DIR=$(mktemp -d)
  local caddy_src="Caddyfile"
  [[ "$TEST_MODE" == "1" ]] && caddy_src="Caddyfile.test"

  fetch_asset "compose.yml" "$CLEANUP_DIR/compose.yml"
  fetch_asset "$caddy_src" "$CLEANUP_DIR/Caddyfile"
  fetch_asset "sync-cmd" "$CLEANUP_DIR/sync-cmd"

  install -m 644 "$CLEANUP_DIR/compose.yml" "$COMPOSE_FILE"
  install -m 644 "$CLEANUP_DIR/Caddyfile" "$INSTALL_DIR/Caddyfile"
  install -D -m 755 "$CLEANUP_DIR/sync-cmd" "$BIN_PATH"
  rm -rf "$CLEANUP_DIR"
  CLEANUP_DIR=""

  local env_tmp
  env_tmp=$(umask 077 && mktemp "$INSTALL_DIR/.env.XXXXXX")
  {
    printf 'SYNCCMD_VERSION=%s\n' "$SYNCCMD_VERSION"
    printf 'CADDY_VERSION=%s\n' "$CADDY_VERSION"
    [[ -n "$PUBLIC_IP" ]] && printf 'PUBLIC_IP=%s\n' "$PUBLIC_IP"
    [[ -n "$PUBLIC_IP6" ]] && printf 'PUBLIC_IP6=%s\n' "$PUBLIC_IP6"
    printf 'MAX_DATA_GB=%s\n' "$MAX_DATA_GB"
    printf 'LOG_LEVEL=info\n'
    if [[ "$TEST_MODE" == "1" ]]; then
      printf 'SYNCCMD_TLS_INTERNAL=1\n'
      [[ -n "${SYNCCMD_IMAGE:-}" ]] && printf 'SYNCCMD_IMAGE=%s\n' "$SYNCCMD_IMAGE"
      [[ -n "${SYNCCMD_CADDY_IMAGE:-}" ]] && printf 'SYNCCMD_CADDY_IMAGE=%s\n' "$SYNCCMD_CADDY_IMAGE"
    fi
  } > "$env_tmp"
  chmod 600 "$env_tmp"
  mv "$env_tmp" "$ENV_FILE"

  # Открываем порты только если ufw уже включён — никогда не включаем ufw сами (может отрезать SSH).
  if command -v ufw >/dev/null 2>&1 && LC_ALL=C ufw status 2>/dev/null | grep -qi 'Status: active'; then
    ufw allow 80/tcp >/dev/null
    ufw allow 443/tcp >/dev/null
    ufw allow 443/udp >/dev/null
    printf '  ✓ Открыты порты 80/tcp, 443/tcp, 443/udp в ufw\n'
  fi
  printf 'Файлы готовы … ✓\n'
}

# --- шаг 5: образы и запуск ------------------------------------------------------------

pull_and_start() {
  if [[ "${SYNCCMD_NO_PULL:-0}" != "1" ]]; then
    printf 'Скачиваю Sync.CMD …\n'
    if ! compose pull; then
      die "не удалось скачать образы из GitHub Container Registry (ghcr.io). Проверьте выход сервера в интернет и доступность ghcr.io."
    fi
    printf 'Скачиваю Sync.CMD … ✓\n'
  fi

  printf 'Запускаю …\n'
  compose up -d
  if ! wait_healthz 45; then
    die "сервер не ответил на /healthz за 45 секунд. Подробности: sync-cmd logs server"
  fi
  printf 'Запускаю … ✓\n'
}

# --- шаг 6: настройка (неинтерактивная, терминал или браузер) --------------------------

restart_for_publish() {
  printf 'Перезапускаю сервер, чтобы применить настройки публикации…\n'
  compose restart server
  wait_healthz 45 || die "сервер не поднялся после перезапуска. Подробности: sync-cmd logs server"
}

configure_noninteractive() {
  local status_json saved_pub domain pub force_flag=()
  status_json=$(run_setup status --json)
  if json_is_configured "$status_json"; then
    printf 'Сервер уже настроен:\n'
    run_setup status
    return 0
  fi

  saved_pub=$(json_string_field "$status_json" "publishDomain")
  domain="${SYNCCMD_DOMAIN:-$(json_string_field "$status_json" "domain")}"
  pub="${SYNCCMD_PUBLISH_DOMAIN:-$saved_pub}"
  [[ -n "$domain" ]] || die "в режиме SYNCCMD_NONINTERACTIVE=1 задайте SYNCCMD_DOMAIN"
  [[ "${SYNCCMD_FORCE_DNS:-0}" == "1" ]] && force_flag=(--force)

  local args=(domain "$domain")
  [[ -n "$pub" ]] && args+=(--publish "$pub")
  (( ${#force_flag[@]} > 0 )) && args+=("${force_flag[@]}")

  run_setup "${args[@]}"
  status_json=$(run_setup status --json)
  domain=$(json_string_field "$status_json" "domain")
  pub=$(json_string_field "$status_json" "publishDomain")
  if [[ "$pub" != "$saved_pub" ]]; then
    restart_for_publish
  fi

  if ! run_setup certificate; then
    diagnose_caddy_logs
    exit 1
  fi

  if [[ -n "${SYNCCMD_ADMIN_PASSWORD:-}" ]]; then
    printf '%s\n' "$SYNCCMD_ADMIN_PASSWORD" | run_setup password
    print_done "$domain"
  else
    local token
    token=$(run_setup token)
    printf '\nСертификат готов. Задайте пароль панели в браузере по защищённой ссылке:\n'
    printf '  https://%s/?setup=%s\n\n' "$domain" "$token"
  fi
}

configure_browser() {
  local status_json token saved_domain url
  status_json=$(run_setup status --json)
  saved_domain=$(json_string_field "$status_json" "domain")
  token=$(run_setup token)

  url="http://${PUBLIC_IP:-<IP сервера>}/?setup=${token}"
  printf '\nОткройте в браузере:\n  %s\n' "$url"
  if [[ -n "$saved_domain" ]]; then
    printf 'Если сертификат уже получен, можно сразу открыть:\n  https://%s/?setup=%s\n' "$saved_domain" "$token"
  fi
  printf '\nТерминал можно закрыть — настройка продолжится в браузере.\n'
  printf 'Жду завершения настройки…\n'

  while true; do
    sleep 5
    status_json=$(run_setup status --json 2>/dev/null || true)
    if json_is_configured "$status_json"; then
      saved_domain=$(json_string_field "$status_json" "domain")
      print_done "${saved_domain:-ваш-домен}"
      return 0
    fi
  done
}

is_yes() {
  case "$1" in
    д|Д|y|Y) return 0 ;;
    *) return 1 ;;
  esac
}

is_no() {
  case "$1" in
    н|Н|n|N) return 0 ;;
    *) return 1 ;;
  esac
}

configure_terminal() {
  local status_json saved_domain saved_pub old_pub domain pub want_pub rc choice pw pw2
  status_json=$(run_setup status --json)
  saved_domain=$(json_string_field "$status_json" "domain")
  saved_pub=$(json_string_field "$status_json" "publishDomain")
  old_pub="$saved_pub"

  # 1. Адрес сервера (и публикации)
  if [[ -n "$saved_domain" ]]; then
    printf '\nАдрес сервера уже сохранён: %s%s\n' "$saved_domain" "${saved_pub:+, публикация: $saved_pub}"
    choice=$(tty_read 'Оставить этот адрес? [Д/н] ') || die "ввод прерван."
    if is_no "$choice"; then
      saved_domain=""
      saved_pub=""
    fi
  fi

  domain="$saved_domain"
  pub="$saved_pub"

  while [[ -z "$domain" ]]; do
    printf '\nАдрес сервера — домен, по которому к нему будут подключаться устройства.\n'
    printf 'Например: sync.example.ru\n'
    domain=$(tty_read '> ') || die "ввод прерван."
    [[ -n "$domain" ]] || continue

    want_pub=$(tty_read 'Включить публикацию заметок по ссылке? Понадобится второй адрес, например pub.example.ru [д/Н] ') || die "ввод прерван."
    pub=""
    if is_yes "$want_pub"; then
      pub=$(tty_read 'Адрес публикации (например, pub.example.ru): ') || die "ввод прерван."
    fi

    local force=0 read_rc
    while true; do
      local args=(domain "$domain")
      [[ -n "$pub" ]] && args+=(--publish "$pub")
      (( force == 1 )) && args+=(--force)
      rc=0
      run_setup "${args[@]}" || rc=$?
      if (( rc == 0 )); then
        status_json=$(run_setup status --json)
        domain=$(json_string_field "$status_json" "domain")
        pub=$(json_string_field "$status_json" "publishDomain")
        if [[ "$pub" != "$old_pub" ]]; then
          restart_for_publish
          old_pub="$pub"
        fi
        break
      elif (( rc == 1 )); then
        domain=""
        break
      else
        printf '  Проверяю каждые 20 секунд. Enter — сейчас, c — ввести другой адрес, f — принудительно (NAT), Ctrl+C — выйти.\n'
        choice=""
        read_rc=0
        read -r -t 20 choice </dev/tty || read_rc=$?
        # read_rc == 1 (не таймаут >128) означает EOF (Ctrl+D).
        if (( read_rc == 1 )); then
          die "ввод прерван."
        fi
        case "$choice" in
          c|C)
            domain=""
            break
            ;;
          f|F)
            choice=$(tty_read 'Точно продолжить, хотя запись указывает не на этот сервер? [д/Н] ') || die "ввод прерван."
            is_yes "$choice" && force=1
            ;;
        esac
      fi
    done
  done

  # 2. Сертификат
  while true; do
    printf '\nПолучаю сертификат Let'\''s Encrypt …\n'
    if run_setup certificate; then
      break
    fi
    diagnose_caddy_logs
    choice=$(tty_read 'Попробовать ещё раз? [Д/н] ') || die "ввод прерван."
    if is_no "$choice"; then
      printf 'Остановлено. Когда исправите причину, запустите установщик снова — он продолжит с этого места.\n'
      exit 1
    fi
  done

  # 3. Пароль панели
  printf '\nПароль для входа в панель (логин admin).\n'
  printf 'Придумайте пароль не короче 8 символов или нажмите Enter — придумаю сам.\n'
  while true; do
    pw=$(tty_read_secret '> ') || die "ввод прерван."
    if [[ -z "$pw" ]]; then
      pw=$(generate_password)
      printf '\n  Пароль панели (логин admin):  %s\n\n' "$pw"
      printf 'Больше этот пароль нигде не показывается и ни в каком файле не хранится.\n'
      tty_read 'Сохраните пароль в надёжном месте и нажмите Enter: ' >/dev/null || die "ввод прерван."
      break
    fi
    if (( ${#pw} < 8 || ${#pw} > 200 )); then
      printf 'Пароль должен быть от 8 до 200 символов.\n'
      continue
    fi
    pw2=$(tty_read_secret 'Повторите: ') || die "ввод прерван."
    if [[ "$pw" != "$pw2" ]]; then
      printf 'Пароли не совпадают — попробуйте ещё раз.\n'
      continue
    fi
    break
  done

  printf '%s\n' "$pw" | run_setup password
  print_done "$domain"
}

print_done() {
  local domain="$1"
  cat <<EOF

Готово!
  Панель:  https://${domain}   логин admin
  Дальше:  откройте панель — там три шага до первого подключённого устройства.
  Управление сервером: sync-cmd help
EOF
}

main() {
  printf 'Sync.CMD %s — установка сервера синхронизации Obsidian\n\n' "$SYNCCMD_VERSION"
  check_root

  local resuming=0
  if [[ -f "$COMPOSE_FILE" && -f "$ENV_FILE" ]]; then
    resuming=1
    printf 'Найдена установка в %s — проверяю состояние…\n' "$INSTALL_DIR"
    ensure_docker
    if compose ps -q server 2>/dev/null | grep -q .; then
      compose up -d
      wait_healthz 45 || die "существующий сервер не ответил на /healthz. Подробности: sync-cmd logs server"
    else
      pull_and_start
    fi
    local st
    st=$(run_setup status --json)
    if json_is_configured "$st"; then
      printf 'Sync.CMD уже установлен и настроен:\n'
      run_setup status
      return 0
    fi
    printf 'Настройка ещё не закончена — продолжаю с того же места.\n'
  fi

  if (( resuming == 0 )); then
    printf 'Проверяю сервер\n'
    check_os_and_arch
    check_resources
    check_ports
    ensure_docker
    detect_public_ip
    write_files
    pull_and_start

    # Переустановка поверх сохранённого Docker-тома data (после uninstall без --purge): пользователь уже есть.
    local st
    st=$(run_setup status --json)
    if json_is_configured "$st"; then
      printf '\nНайдены данные предыдущей установки — настройка не требуется:\n'
      run_setup status
      return 0
    fi
  else
    # На случай, если PUBLIC_IP нужен для ссылки браузерного мастера при возобновлении.
    if [[ -z "$PUBLIC_IP" ]]; then
      PUBLIC_IP=$(awk -F= '$1=="PUBLIC_IP" {sub(/^[^=]*=/,""); print; exit}' "$ENV_FILE" || true)
    fi
  fi

  if [[ "$NONINTERACTIVE" == "1" ]]; then
    configure_noninteractive
    return 0
  fi

  require_tty
  printf '\nКак удобнее продолжить настройку?\n'
  printf '  1) Здесь, в терминале (рекомендую)\n'
  printf '  2) В браузере\n'
  local mode
  mode=$(tty_read '> ') || die "ввод прерван."
  if [[ "$mode" == "2" ]]; then
    configure_browser
  else
    configure_terminal
  fi
}

main "$@"
