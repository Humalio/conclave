#!/usr/bin/env bash
# Set up and start Conclave with Docker: choose a vault, choose how it is reached, get an admin login.
#
#   deploy/setup.sh                                   # asks for anything not given
#   deploy/setup.sh --vault ~/Notes --mode local
#   deploy/setup.sh --demo --mode lan --host hub.example.internal
#   deploy/setup.sh --vault /srv/notes --mode domain --host hub.example.com --email you@example.com
#
# Modes
#   local   This machine only: HTTPS on loopback with an internal CA. Supports Add PC.
#   http    This machine only: console and MCP over HTTP. Cannot pair a connector.
#   lan     Other machines on your network: everything on https://HOST:8443 with an internal
#           certificate. Plain http://HOST:8080 also carries MCP and bridge traffic, unencrypted.
#   domain  A public DNS name pointing here: everything on https://DOMAIN with Let's Encrypt.
#
# Creates the configuration and starts Docker. --yes accepts the same-PC HTTPS and empty vault
# defaults. --no-start only writes the configuration. --resume finishes an interrupted setup
# with the existing configuration and keys. Read the initial login from .env.first-login locally.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

vault="" demo=0 mode="" host="" email="" admin="admin" force=0 start=1 assume_yes=0 resume=0
http_port="" https_port=""
first_login=.env.first-login

usage() { sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }
die() { echo "setup: $*" >&2; exit 1; }
ask() { # ask VAR "Prompt" [default]
  local __var=$1 __prompt=$2 __def=${3:-} __val
  if [[ $assume_yes -eq 1 ]]; then printf -v "$__var" '%s' "$__def"; return; fi
  [[ -t 0 ]] || die "interactive input is unavailable. Use --yes for the defaults, or pass your choices as options."
  read -r -p "$__prompt${__def:+ [$__def]}: " __val || true
  printf -v "$__var" '%s' "${__val:-$__def}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --vault) vault=${2:?}; shift 2 ;;
    --demo) demo=1; shift ;;
    --mode) mode=${2:?}; shift 2 ;;
    --host) host=${2:?}; shift 2 ;;
    --email) email=${2:?}; shift 2 ;;
    --admin) admin=${2:?}; shift 2 ;;
    --http-port) http_port=${2:?}; shift 2 ;;
    --https-port) https_port=${2:?}; shift 2 ;;
    --force) force=1; shift ;;
    --resume) resume=1; shift ;;
    --no-start) start=0; shift ;;
    -y|--yes) assume_yes=1; shift ;;
    -h|--help) usage ;;
    *) echo "setup: unknown option $1" >&2; usage 1 ;;
  esac
done

command -v docker >/dev/null || die "Docker is required (https://docs.docker.com/engine/install/)."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (the 'docker compose' command)."
if [[ $resume -eq 1 ]]; then
  [[ $force -eq 0 && $start -eq 1 && $demo -eq 0 && -z $vault$mode$host$email$http_port$https_port && $admin == admin ]] ||
    die "run --resume on its own to keep the existing configuration"
  [[ -f .env ]] && grep -q '^# Written by deploy/setup.sh ' .env ||
    die "--resume needs an existing .env written by setup.sh. For a manually configured hub use 'docker compose up -d'."
else
  [[ ! -e data/agent-hub.db && ! -e $first_login ]] ||
    die "this checkout already has hub data or an admin login. Use --resume, or restore its original .env from backup. A new pepper would invalidate existing keys."
  [[ ! -e .env || $force -eq 1 ]] || die ".env already exists. Use 'deploy/setup.sh --resume' to finish setup with the same keys."
fi
if [[ $start -eq 1 ]]; then
  docker info >/dev/null 2>&1 || die "Docker is not ready. Start Docker Desktop or the Docker daemon, wait for it to be ready, and rerun setup."
  command -v curl >/dev/null || die "curl is required to verify the address you will open in your browser."
fi

platform="$(uname -s)"
windows=0
case "$platform" in MINGW*|MSYS*|CYGWIN*) windows=1 ;; esac

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
if [[ $resume -eq 1 ]]; then
  public_url="$(env_value PUBLIC_URL)"
  admin="$(env_value ADMIN_USERNAME)"
  password="$(env_value ADMIN_PASSWORD)"
  vault="$(env_value VAULT_HOST_DIR)"
  http_port="$(env_value HTTP_PORT)"
  internal_ca=0
  case "$(env_value HTTPS_MODE)" in
    lan) internal_ca=1; mode=lan; [[ "$(env_value HTTPS_BIND)" != 127.0.0.1 ]] || mode=local ;;
    domain) mode=domain ;;
    '') mode=http ;;
    *) die "unknown HTTPS_MODE in .env" ;;
  esac
  [[ -n $public_url && -n $admin ]] || die "the saved configuration needs PUBLIC_URL and ADMIN_USERNAME"
  echo "Resuming setup at $public_url with the existing configuration."
else
# ── vault ──────────────────────────────────────────────────────────────────────────────────────
[[ -z $vault || $demo -eq 0 ]] || die "choose either --vault or --demo"
if [[ -z $vault && $demo -eq 0 ]]; then
  echo "The vault is the folder Conclave can read and write as agents work. Use an empty folder for your first test."
  ask vault "Which folder should Conclave use? Press Enter to use ./vault" ""
  if [[ -z $vault ]]; then
    vault="$root/vault"
    mkdir -p "$vault"
  fi
fi
if [[ $demo -eq 1 ]]; then
  vault="$root/vault"
  if [[ -e $vault ]]; then echo "Using the existing ./vault (not overwritten)."
  else cp -r eval/vault "$vault"; echo "Copied the Early Echo vault to ./vault."; fi
fi
vault="${vault/#\~/$HOME}"
[[ -d $vault ]] || die "vault folder not found: $vault"
vault="$(cd "$vault" && pwd)"
[[ -w $vault ]] || echo "Note: $vault is not writable by $(id -un); agents will only be able to read it."

# ── mode and address ───────────────────────────────────────────────────────────────────────────
if [[ -z $mode ]]; then
  echo "local: teammates and agents on this computer can use Conclave over HTTPS."
  echo "lan: computers on your network can connect. You'll need to trust the hub's certificate in your browser."
  echo "domain: computers outside your network can connect. You'll need a public DNS name and reachable ports 80 and 443."
  echo "http: try the console or connect a direct MCP client on this computer. Managed connectors need HTTPS."
  ask mode "Who needs to reach Conclave?" "local"
fi
valid_port() {
  [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] && (( 10#$1 <= 65535 ))
}
bind=127.0.0.1
case "$mode" in
  local)
    host=${host:-localhost}
    [[ $host == localhost || $host == 127.0.0.1 ]] || die "local mode needs localhost or 127.0.0.1. Use lan mode for another host."
    http_port=${http_port:-8080}; https_port=${https_port:-8443}
    public_url="https://$host:$https_port" ;;
  http)
    http_port=${http_port:-8080}
    public_url="http://localhost:$http_port" ;;
  lan)
    if [[ -z $host ]]; then
      guess=""
      if [[ $windows -eq 1 ]] && command -v powershell.exe >/dev/null; then
        guess="$(powershell.exe -NoProfile -NonInteractive -Command '(Get-NetIPConfiguration | Where-Object IPv4DefaultGateway | Select-Object -First 1).IPv4Address.IPAddress | Select-Object -First 1' 2>/dev/null | tr -d '\r' || true)"
      elif [[ $platform == Darwin ]]; then
        iface="$(route -n get default 2>/dev/null | awk '/interface:/ {print $2}' || true)"
        [[ -z $iface ]] || guess="$(ipconfig getifaddr "$iface" 2>/dev/null || true)"
      else
        guess="$( (hostname -I 2>/dev/null || true) | awk '{print $1}')"
      fi
      ask host "Which address will the other computers open to reach this hub?" "$guess"
    fi
    [[ -n $host ]] || die "lan mode needs --host"
    http_port=${http_port:-8080}; https_port=${https_port:-8443}
    bind=0.0.0.0
    public_url="https://$host:$https_port" ;;
  domain)
    [[ -z $host ]] && ask host "Public domain name (its DNS must point at this machine)" ""
    [[ -z $email ]] && ask email "Which email should Let's Encrypt use for certificate notices?" ""
    [[ -n $host && -n $email ]] || die "domain mode needs --host and --email"
    http_port=${http_port:-80}; https_port=${https_port:-443}
    [[ $http_port == 80 && $https_port == 443 ]] || die "domain mode uses ports 80 and 443 for public HTTPS"
    bind=0.0.0.0
    public_url="https://$host" ;;
  *) die "mode must be local, http, lan or domain" ;;
esac
valid_port "$http_port" || die "choose an HTTP port from 1 to 65535"
if [[ $mode != http ]]; then
  valid_port "$https_port" || die "choose an HTTPS port from 1 to 65535"
  [[ $http_port != "$https_port" ]] || die "HTTP and HTTPS need separate ports"
fi
[[ -z $host || $host =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "use a hostname or IPv4 address without a scheme, port or path"
[[ $admin =~ ^[A-Za-z0-9_.@-]+$ ]] || die "the admin username may contain letters, digits, dots, underscores, @ and dashes"
[[ -z $email || $email =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$ ]] || die "enter an email address for certificate notices"
internal_ca=0
[[ $mode != local && $mode != lan ]] || internal_ca=1
caddy_mode=$mode
[[ $mode != local ]] || caddy_mode=lan

# ── secrets and .env ───────────────────────────────────────────────────────────────────────────
rand() { if command -v openssl >/dev/null; then openssl rand -hex "$1"; else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi; }
pepper="$(rand 32)"
password="$(rand 18)"
# ./data holds the database and blobs: owner only. The umask below comes too late for it, and an
# existing ./data from an earlier setup is tightened as well.
umask 077
mkdir -p data
vault_host=$vault
if [[ $windows -eq 1 ]]; then
  vault_host="$(cygpath -am "$vault")"
  hub_uid=1000 hub_gid=1000
else
  chmod 700 data 2>/dev/null || echo "Note: could not restrict ./data to its owner (chmod 700); check who owns it."
  hub_uid="$(id -u)" hub_gid="$(id -g)"
fi
# --force: start from a new file. Writing over the old one would keep its mode, possibly world-readable.
rm -f .env
{
  echo "# Written by deploy/setup.sh on $(date -u +%Y-%m-%dT%H:%MZ). See .env.example for every setting."
  printf "VAULT_HOST_DIR='%s'\n" "${vault_host//\'/\\\'}"
  echo "VAULT_ALIAS=vault"
  echo "KEY_PEPPER=$pepper"
  echo "ADMIN_USERNAME=$admin"
  echo "ADMIN_PASSWORD=$password"
  echo "PUBLIC_URL=$public_url"
  echo "HUB_UID=$hub_uid"
  echo "HUB_GID=$hub_gid"
  if [[ $mode == http ]]; then
    echo "HUB_BIND=$bind"
    echo "HUB_PORT=$http_port"
  else
    echo "COMPOSE_PATH_SEPARATOR=:"
    echo "COMPOSE_FILE=docker-compose.yml:deploy/docker-compose.https.yml"
    echo "HTTPS_MODE=$caddy_mode"
    echo "HUB_HOST=$host"
    echo "HTTP_PORT=$http_port"
    echo "HTTPS_PORT=$https_port"
    echo "HTTPS_BIND=$bind"
    [[ $internal_ca -eq 0 ]] || echo "CA_CERT_FILE=/data/hub-ca.pem"
    if [[ -n $email ]]; then echo "ACME_EMAIL=$email"; fi
  fi
} > .env
umask 022
echo "Wrote .env. Back up KEY_PEPPER with ./data: losing it invalidates every key."
if [[ $windows -eq 1 ]]; then echo "Keep this checkout and its .env and data folder under your Windows account."; fi
fi

if [[ $start -ne 1 ]]; then
  echo "When you're ready, run: deploy/setup.sh --resume"
  if [[ $mode == http ]]; then echo "HTTP mode supports the console and MCP only. Add PC needs HTTPS. Use --mode local to pair a connector on this PC."; fi
  echo "The configuration has a private bootstrap password. Keep .env private."
  exit 0
fi

# ── start and wait ─────────────────────────────────────────────────────────────────────────────
wait_healthy() {
  echo -n "Waiting for the hub"
  for _ in $(seq 1 60); do
    if docker compose exec -T agent-hub node -e "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then echo; return 0; fi
    echo -n "."; sleep 2
  done
  echo
  return 1
}
# Save the first login before starting. A later failure must not strand the account.
if [[ -n $password && ! -e $first_login && ! -e data/agent-hub.db ]]; then
  (umask 077; set -o noclobber; printf 'Console: %s\nUsername: %s\nPassword: %s\n' "$public_url" "$admin" "$password" > "$first_login")
fi
docker compose up -d --build || die "Docker could not start Conclave. Check 'docker compose ps' and 'docker compose logs'. Then run 'deploy/setup.sh --resume'."
wait_healthy || die "the hub did not become healthy. Check 'docker compose logs agent-hub', then run 'deploy/setup.sh --resume'."

if [[ $internal_ca -eq 1 ]]; then
  ca_tmp="$(mktemp data/.hub-ca.XXXXXX)"
  trap 'rm -f -- "$ca_tmp"' EXIT
  for _ in $(seq 1 30); do
    if MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > "$ca_tmp" 2>/dev/null &&
      grep -q '^-----END CERTIFICATE-----' "$ca_tmp"; then
      break
    fi
    sleep 1
  done
  grep -q '^-----END CERTIFICATE-----' "$ca_tmp" || die "Caddy did not create its root certificate. Check 'docker compose logs caddy'."
  chmod 644 "$ca_tmp" || [[ $windows -eq 1 ]]
  mv -f "$ca_tmp" data/hub-ca.pem
  trap - EXIT
  docker compose exec -T agent-hub node -e "const {X509Certificate}=require('node:crypto'); const cert=new X509Certificate(require('node:fs').readFileSync('/data/hub-ca.pem')); if(!cert.ca) process.exit(1)" ||
    die "the hub cannot read Caddy's root certificate at /data/hub-ca.pem"
fi

# Verify the same address the user and connector will use, with the expected CA.
check_tls=()
[[ $internal_ca -eq 0 ]] || check_tls=(--cacert data/hub-ca.pem)
check_public_address() {
  curl -fsS --noproxy '*' --retry 5 --retry-connrefused --retry-max-time 35 --connect-timeout 4 --max-time 8 \
    "${check_tls[@]}" -o /dev/null "$public_url/health" ||
    die "Docker is running but $public_url did not pass the health check. Check the URL, ports and 'docker compose logs caddy' for HTTPS, then run 'deploy/setup.sh --resume'."
}
check_public_address

# The admin exists once /health answers (it is created before the server listens). Drop the password
# from .env and recreate the container, so it lives on in neither the file nor the container's environment.
if [[ -n $password ]]; then
  tmp="$(mktemp .env.XXXXXX)"
  grep -v '^ADMIN_PASSWORD=' .env > "$tmp"
  mv "$tmp" .env
  docker compose up -d --force-recreate agent-hub || die "could not recreate the hub; run 'deploy/setup.sh --resume'"
  wait_healthy || die "the hub did not come back; check 'docker compose logs agent-hub', then run 'deploy/setup.sh --resume'"
  check_public_address
fi
cat <<EOF

Conclave's console address passed the health check.
  Console    $public_url
  User       $admin
  MCP        $public_url/mcp
  Vault      $vault
EOF
if [[ -f $first_login ]]; then
  echo "Open $first_login locally for the initial password. Save it in your password manager, then remove that file."
else
  echo "Sign in with your existing admin password."
fi
if [[ $internal_ca -eq 1 ]]; then
  cat <<EOF

Caddy's public root certificate is saved at data/hub-ca.pem. Trust it in the browser's
certificate store, then open the HTTPS console and choose Add → A new PC. Paste the
generated prompt into the agent on the PC to pair. The connector pins the CA independently.
  Windows: certutil -user -addstore Root data/hub-ca.pem
  macOS:   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain data/hub-ca.pem
  Linux:   sudo cp data/hub-ca.pem /usr/local/share/ca-certificates/conclave-hub.crt && sudo update-ca-certificates
For direct Node.js clients, set NODE_EXTRA_CA_CERTS to the absolute path of data/hub-ca.pem.
EOF
fi
if [[ $mode == lan ]]; then echo "Plain HTTP on port $http_port is available for legacy MCP and bridge clients. It sends credentials and files unencrypted."; fi
if [[ $mode == http ]]; then echo "HTTP mode supports the console and MCP only. Add PC needs HTTPS. Use --mode local to pair a connector on this PC."; fi
echo "For connector pairing and your first task, follow docs/first-run.md."
