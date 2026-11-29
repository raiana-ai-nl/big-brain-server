#!/usr/bin/env bash
# Generate a locally trusted TLS certificate for the Big Brain server.
#
#   ./scripts/generate-certs.sh <LAN-IP> [hostname] [--force] [--openssl]
#
# Writes to ./certs:
#   server.crt   leaf certificate (SANs: LAN IP, optional hostname, localhost, 127.0.0.1, ::1)
#   server.key   private key (mode 600)
#   rootCA.pem   PUBLIC certificate of the local CA, to install on test phones.
#                The CA's private key never leaves your machine's CA directory.
#
# Uses mkcert (preferred). With --openssl (or when mkcert is missing and you
# confirm), a local CA is created with openssl in ~/.big-brain-ca instead.
set -euo pipefail

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

IP=""; NAME=""; FORCE=0; USE_OPENSSL=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --openssl) USE_OPENSSL=1 ;;
    -h|--help) usage ;;
    -*) echo "Unknown option: $arg" >&2; usage ;;
    *) if [[ -z "$IP" ]]; then IP="$arg"; elif [[ -z "$NAME" ]]; then NAME="$arg"; else usage; fi ;;
  esac
done
[[ -n "$IP" ]] || usage

if ! [[ "$IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  echo "Error: '$IP' is not an IPv4 address (find yours with: ipconfig getifaddr en0  /  hostname -I)" >&2
  exit 1
fi
if [[ -n "$NAME" && ! "$NAME" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then
  echo "Error: '$NAME' is not a valid hostname" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/certs"
mkdir -p "$OUT"
CRT="$OUT/server.crt"; KEY="$OUT/server.key"; CA_OUT="$OUT/rootCA.pem"

if [[ -e "$CRT" || -e "$KEY" ]] && [[ $FORCE -eq 0 ]]; then
  if [[ -t 0 ]]; then
    read -r -p "Certificates already exist in $OUT. Overwrite? [y/N] " answer
    [[ "$answer" =~ ^[Yy]$ ]] || { echo "Aborted; existing certificates kept."; exit 1; }
  else
    echo "Certificates already exist in $OUT; re-run with --force to overwrite." >&2
    exit 1
  fi
fi

SANS=("$IP" localhost 127.0.0.1 ::1)
[[ -n "$NAME" ]] && SANS+=("$NAME")

if [[ $USE_OPENSSL -eq 0 ]] && ! command -v mkcert >/dev/null 2>&1; then
  echo "mkcert is not installed (macOS: brew install mkcert nss; Linux: see https://github.com/FiloSottile/mkcert)."
  if [[ -t 0 ]]; then
    read -r -p "Use the openssl fallback instead? [y/N] " answer
    [[ "$answer" =~ ^[Yy]$ ]] || exit 1
  else
    echo "Re-run with --openssl to use the openssl fallback." >&2
    exit 1
  fi
  USE_OPENSSL=1
fi

if [[ $USE_OPENSSL -eq 0 ]]; then
  # Creates the CA on first use and trusts it on this machine (may ask for your password).
  mkcert -install
  mkcert -cert-file "$CRT" -key-file "$KEY" "${SANS[@]}"
  cp "$(mkcert -CAROOT)/rootCA.pem" "$CA_OUT"
else
  CA_DIR="${BIG_BRAIN_CA_DIR:-$HOME/.big-brain-ca}"
  mkdir -p "$CA_DIR"; chmod 700 "$CA_DIR"
  if [[ ! -f "$CA_DIR/rootCA.pem" ]]; then
    echo "Creating local CA in $CA_DIR"
    openssl req -x509 -new -newkey rsa:3072 -nodes -sha256 -days 3650 \
      -subj "/O=Big Brain local development CA/CN=Big Brain Dev CA" \
      -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
      -keyout "$CA_DIR/rootCA-key.pem" -out "$CA_DIR/rootCA.pem" 2>/dev/null
    chmod 600 "$CA_DIR/rootCA-key.pem"
  fi
  SAN_LIST=""
  for s in "${SANS[@]}"; do
    if [[ "$s" =~ ^[0-9.]+$ || "$s" == *:* ]]; then SAN_LIST+="IP:$s,"; else SAN_LIST+="DNS:$s,"; fi
  done
  EXT="$(mktemp)"; CSR="$(mktemp)"
  trap 'rm -f "$EXT" "$CSR"' EXIT
  printf 'subjectAltName=%s\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "${SAN_LIST%,}" > "$EXT"
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=${NAME:-$IP}" -keyout "$KEY" -out "$CSR" 2>/dev/null
  # iOS rejects TLS server certificates valid for more than 825 days.
  openssl x509 -req -in "$CSR" -CA "$CA_DIR/rootCA.pem" -CAkey "$CA_DIR/rootCA-key.pem" -CAcreateserial \
    -days 825 -sha256 -extfile "$EXT" -out "$CRT" 2>/dev/null
  cp "$CA_DIR/rootCA.pem" "$CA_OUT"
fi

chmod 600 "$KEY"
# The container runs as a non-root user and reads the key through a read-only bind mount.
chmod 644 "$CRT" "$CA_OUT"
if [[ "$(uname)" == "Linux" ]]; then chmod 644 "$KEY"; echo "Note: server.key made world-readable so the container user can read it (Linux bind mount)."; fi

echo
echo "Certificate written to $CRT"
echo "  SANs: ${SANS[*]}"
echo "Local CA certificate (install on phones): $CA_OUT"
echo "Server URL for mobile clients: https://$IP:${HOST_PORT:-8443}"
