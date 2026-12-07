#!/usr/bin/env bash
# Vibress One-Command Production Installer (Phase 17)
# Mandatory signature verification for production releases; safe for repeat runs.
set -euo pipefail

INSTALL_DIR="${VIBRESS_INSTALL_DIR:-/opt/vibress}"
SITE_URL="${VIBRESS_SITE_URL:-http://localhost:8080}"
RELEASE_VERSION="${VIBRESS_VERSION:-1.2.0}"
RELEASE_BASE_URL="${VIBRESS_RELEASE_BASE_URL:-https://github.com/vibress/vibress/releases/download}"
MIN_DISK_GB="${VIBRESS_MIN_DISK_GB:-5}"
MIN_MEM_MB="${VIBRESS_MIN_MEM_MB:-1536}"
NON_INTERACTIVE="false"
DRY_RUN="false"
PREREQUISITES_ONLY="false"
VERIFY_SIGNATURES="true"
BUNDLE_DIR=""
MANIFEST_FILE=""
CHECKSUM_FILE=""
COMPOSE_FILE_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: install.sh [options]
  --dir <path>                         Target installation directory (default: /opt/vibress)
  --site-url <url>                     Public site URL (default: http://localhost:8080)
  --version <semver>                   Release version (default: 1.2.0)
  --release-base-url <url>             Base URL for signed release assets
  --bundle-dir <path>                  Local directory containing signed release descriptor & bundle
  --min-disk-gb <n>                    Minimum free disk space in GiB (default: 5)
  --min-mem-mb <n>                     Minimum memory in MiB (default: 1536)
  --manifest <path>                    Path to release descriptor/manifest JSON to verify
  --checksums <path>                   Path to SHA256SUMS file to verify
  --verify-signatures                  Require cosign signature verification (default: true)
  --insecure-skip-signature-verification
                                       Disable signature check (for local/dev rehearsal only)
  --non-interactive                    Do not prompt for input
  --dry-run                            Validate prerequisites, signatures, and bundle in a temp dir without mutating --dir or starting containers
  --prerequisites-only                 With --dry-run, check host prerequisites only without verifying release artifacts
  -h, --help                           Show help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --site-url) SITE_URL="$2"; shift 2 ;;
    --version) RELEASE_VERSION="$2"; shift 2 ;;
    --release-base-url) RELEASE_BASE_URL="$2"; shift 2 ;;
    --bundle-dir) BUNDLE_DIR="$2"; shift 2 ;;
    --min-disk-gb) MIN_DISK_GB="$2"; shift 2 ;;
    --min-mem-mb) MIN_MEM_MB="$2"; shift 2 ;;
    --manifest) MANIFEST_FILE="$2"; shift 2 ;;
    --checksums) CHECKSUM_FILE="$2"; shift 2 ;;
    --verify-signatures) VERIFY_SIGNATURES="true"; shift ;;
    --insecure-skip-signature-verification) VERIFY_SIGNATURES="false"; shift ;;
    --non-interactive) NON_INTERACTIVE="true"; shift ;;
    --dry-run) DRY_RUN="true"; shift ;;
    --prerequisites-only) PREREQUISITES_ONLY="true"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ "$PREREQUISITES_ONLY" = "true" ] && [ "$DRY_RUN" != "true" ]; then
  echo "--prerequisites-only requires --dry-run." >&2
  exit 2
fi
if [ "$DRY_RUN" = "true" ] && [ "$PREREQUISITES_ONLY" = "false" ] && [ -z "$BUNDLE_DIR" ] && [ -z "$MANIFEST_FILE" ]; then
  echo "Full dry-run verification requires --bundle-dir or --manifest; pass --prerequisites-only for host-only checks." >&2
  exit 2
fi

# 1. Validate inputs (reject multi-line / control characters)
case "$SITE_URL" in
  *$'\n'*|*$'\r'*) echo "Invalid --site-url: control characters not allowed" >&2; exit 2 ;;
esac
if ! printf '%s' "$SITE_URL" | grep -Eq '^https?://[A-Za-z0-9._:-]+(/.*)?$'; then
  echo "Invalid --site-url: $SITE_URL" >&2
  exit 2
fi
case "$RELEASE_VERSION" in
  *$'\n'*|*$'\r'*) echo "Invalid --version: control characters not allowed" >&2; exit 2 ;;
esac
if ! printf '%s' "$RELEASE_VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'; then
  echo "Invalid --version: $RELEASE_VERSION" >&2
  exit 2
fi

# 2. Detect OS and CPU architecture
OS_NAME="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS_NAME" in
  Linux) PLATFORM_OS="linux" ;;
  Darwin) PLATFORM_OS="darwin" ;;
  *) echo "Unsupported operating system: $OS_NAME" >&2; exit 4 ;;
esac

case "$ARCH_RAW" in
  x86_64|amd64) PLATFORM_ARCH="amd64" ;;
  arm64|aarch64) PLATFORM_ARCH="arm64" ;;
  *) echo "Unsupported CPU architecture: $ARCH_RAW" >&2; exit 4 ;;
esac
echo "Detected platform: ${PLATFORM_OS}/${PLATFORM_ARCH}"

# 3. Check prerequisites (Docker, Docker Compose, OpenSSL, Disk, Memory)
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required but not installed." >&2
  exit 4
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Compose v2 is required." >&2
  exit 4
fi
if ! command -v openssl >/dev/null 2>&1; then
  echo "OpenSSL is required to generate cryptographic secrets." >&2
  exit 4
fi

DRY_RUN_STAGE=""
LOCK_FILE=""
cleanup_install() {
  if [ -n "$LOCK_FILE" ] && [ -f "$LOCK_FILE" ]; then
    rm -f "$LOCK_FILE"
  fi
  if [ -n "$DRY_RUN_STAGE" ] && [ -d "$DRY_RUN_STAGE" ]; then
    rm -rf "$DRY_RUN_STAGE"
  fi
}
trap cleanup_install EXIT INT TERM

if [ "$DRY_RUN" = "true" ]; then
  DISK_CHECK_DIR="$INSTALL_DIR"
  while [ ! -d "$DISK_CHECK_DIR" ]; do
    PARENT_DIR="$(dirname "$DISK_CHECK_DIR")"
    if [ "$PARENT_DIR" = "$DISK_CHECK_DIR" ]; then
      break
    fi
    DISK_CHECK_DIR="$PARENT_DIR"
  done
else
  mkdir -p "$INSTALL_DIR"
  LOCK_FILE="${INSTALL_DIR}/.vibress-install.lock"
  if ! ( set -o noclobber; printf '%s\n' "$$" > "$LOCK_FILE" ) 2>/dev/null; then
    echo "Another installation is already in progress ($LOCK_FILE)." >&2
    exit 3
  fi
  DISK_CHECK_DIR="$INSTALL_DIR"
fi

FREE_KB="$(df -Pk "$DISK_CHECK_DIR" | awk 'NR==2 {print $4}')"
FREE_GB="$((FREE_KB / 1024 / 1024))"
if [ "$FREE_GB" -lt "$MIN_DISK_GB" ]; then
  echo "Insufficient disk space: ${FREE_GB} GiB available, ${MIN_DISK_GB} GiB required." >&2
  exit 4
fi

if [ "$PLATFORM_OS" = "linux" ]; then
  MEM_KB="$(awk '/MemTotal/ {print $2}' /proc/meminfo)"
  MEM_MB="$((MEM_KB / 1024))"
else
  MEM_BYTES="$(sysctl -n hw.memsize)"
  MEM_MB="$((MEM_BYTES / 1024 / 1024))"
fi
if [ "$MEM_MB" -lt "$MIN_MEM_MB" ]; then
  echo "Insufficient memory: ${MEM_MB} MiB available, ${MIN_MEM_MB} MiB required." >&2
  exit 4
fi

if [ "$DRY_RUN" = "true" ] && [ "$PREREQUISITES_ONLY" = "true" ]; then
  echo "Prerequisite-only dry-run checks succeeded for ${PLATFORM_OS}/${PLATFORM_ARCH} (artifacts not verified; ${INSTALL_DIR} untouched)."
  exit 0
fi

# 4. Acquire release artifacts automatically if --bundle-dir / --manifest not provided for live install
if [ "$DRY_RUN" = "false" ] && [ -z "$BUNDLE_DIR" ] && [ -z "$MANIFEST_FILE" ]; then
  BUNDLE_DIR="${INSTALL_DIR}/.release-staging/v${RELEASE_VERSION}"
  mkdir -p "$BUNDLE_DIR"
  TAG="v${RELEASE_VERSION}"
  BASE="${RELEASE_BASE_URL%/}/${TAG}"
  for asset in "vibress-release-descriptor.json" "vibress-release-descriptor.json.sig" "vibress-release-descriptor.json.pem" "vibress-dist-${TAG}.tar.gz" "SHA256SUMS"; do
    curl -fsSL --retry 3 --connect-timeout 10 "${BASE}/${asset}" -o "${BUNDLE_DIR}/${asset}"
  done
fi

if [ -n "$BUNDLE_DIR" ]; then
  CHECKSUM_FILE="${CHECKSUM_FILE:-${BUNDLE_DIR}/SHA256SUMS}"
  MANIFEST_FILE="${MANIFEST_FILE:-${BUNDLE_DIR}/vibress-release-descriptor.json}"
fi

# 5. Verify release checksums & mandatory Cosign signatures
if [ -n "$CHECKSUM_FILE" ]; then
  if [ ! -f "$CHECKSUM_FILE" ]; then
    echo "Missing checksum file: $CHECKSUM_FILE" >&2
    exit 1
  fi
  CHECKSUM_DIR="$(dirname "$CHECKSUM_FILE")"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$CHECKSUM_DIR" && sha256sum -c "$(basename "$CHECKSUM_FILE")")
  else
    (cd "$CHECKSUM_DIR" && shasum -a 256 -c "$(basename "$CHECKSUM_FILE")")
  fi
fi

if [ -z "$MANIFEST_FILE" ] || [ ! -f "$MANIFEST_FILE" ]; then
  echo "Signed release descriptor (--manifest or --bundle-dir) is required in full verification mode." >&2
  exit 1
fi

DESC_REPO="$(sed -n 's/.*"repository": "\([^"]*\)".*/\1/p' "$MANIFEST_FILE" | head -n1)"
DESC_VERSION="$(sed -n 's/.*"version": "\([^"]*\)".*/\1/p' "$MANIFEST_FILE" | head -n1)"
DESC_TAG="$(sed -n 's/.*"tag": "\([^"]*\)".*/\1/p' "$MANIFEST_FILE" | head -n1)"
if [ "$DESC_REPO" != "vibress/vibress" ] || [ "$DESC_VERSION" != "$RELEASE_VERSION" ] || [ "$DESC_TAG" != "v${RELEASE_VERSION}" ]; then
  echo "Release descriptor identity mismatch (repo=${DESC_REPO}, version=${DESC_VERSION}, tag=${DESC_TAG}; expected vibress/vibress, ${RELEASE_VERSION}, v${RELEASE_VERSION})." >&2
  exit 1
fi

if [ "$VERIFY_SIGNATURES" = "true" ]; then
  if ! command -v cosign >/dev/null 2>&1; then
    echo "cosign is required for signature verification." >&2
    exit 4
  fi
  if [ ! -f "${MANIFEST_FILE}.sig" ]; then
    echo "Missing detached signature: ${MANIFEST_FILE}.sig" >&2
    exit 1
  fi
  if [ -n "${COSIGN_PUBLIC_KEY:-}" ]; then
    cosign verify-blob --key "$COSIGN_PUBLIC_KEY" --signature "${MANIFEST_FILE}.sig" "$MANIFEST_FILE"
  else
    if [ ! -f "${MANIFEST_FILE}.pem" ]; then
      echo "Missing Cosign certificate (${MANIFEST_FILE}.pem) for keyless verification." >&2
      exit 1
    fi
    cosign verify-blob \
      --certificate "${MANIFEST_FILE}.pem" \
      --signature "${MANIFEST_FILE}.sig" \
      --certificate-identity-regexp "^https://github.com/vibress/vibress/.github/workflows/ghcr-publish.yml@refs/(heads/main|tags/v.*)$" \
      --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
      "$MANIFEST_FILE"
  fi
fi

# 6. Verify distribution bundle against signed descriptor BEFORE extracting, then verify compose.dist.yml
if [ -n "$BUNDLE_DIR" ]; then
  BUNDLE_TARBALL="${BUNDLE_DIR}/vibress-dist-v${RELEASE_VERSION}.tar.gz"
  if [ ! -f "$BUNDLE_TARBALL" ]; then
    echo "Missing distribution archive: $BUNDLE_TARBALL" >&2
    exit 1
  fi
  EXPECTED_BUNDLE_SHA="$(sed -n 's/.*"distBundleSha256": "\([^"]*\)".*/\1/p' "$MANIFEST_FILE" | head -n1)"
  if [ -z "$EXPECTED_BUNDLE_SHA" ]; then
    echo "Signed release descriptor is missing required distBundleSha256." >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_BUNDLE_SHA="sha256:$(sha256sum "$BUNDLE_TARBALL" | awk '{print $1}')"
  else
    ACTUAL_BUNDLE_SHA="sha256:$(shasum -a 256 "$BUNDLE_TARBALL" | awk '{print $1}')"
  fi
  if [ "$ACTUAL_BUNDLE_SHA" != "$EXPECTED_BUNDLE_SHA" ]; then
    echo "Distribution bundle SHA-256 mismatch ($ACTUAL_BUNDLE_SHA != $EXPECTED_BUNDLE_SHA)" >&2
    exit 1
  fi
  if [ "$DRY_RUN" = "true" ]; then
    DRY_RUN_STAGE="$(mktemp -d)"
    tar -xzf "$BUNDLE_TARBALL" -C "$DRY_RUN_STAGE"
    EXTRACT_DIR="$DRY_RUN_STAGE"
  else
    tar -xzf "$BUNDLE_TARBALL" -C "$INSTALL_DIR"
    EXTRACT_DIR="$INSTALL_DIR"
  fi
else
  EXTRACT_DIR="$INSTALL_DIR"
fi

if [ ! -f "${EXTRACT_DIR}/compose.dist.yml" ]; then
  echo "Missing required compose.dist.yml in ${EXTRACT_DIR}." >&2
  exit 1
fi
EXPECTED_COMPOSE_SHA="$(sed -n 's/.*"composeSha256": "\([^"]*\)".*/\1/p' "$MANIFEST_FILE" | head -n1)"
if [ -z "$EXPECTED_COMPOSE_SHA" ]; then
  echo "Signed release descriptor is missing required composeSha256." >&2
  exit 1
fi
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_COMPOSE_SHA="sha256:$(sha256sum "${EXTRACT_DIR}/compose.dist.yml" | awk '{print $1}')"
else
  ACTUAL_COMPOSE_SHA="sha256:$(shasum -a 256 "${EXTRACT_DIR}/compose.dist.yml" | awk '{print $1}')"
fi
if [ "$ACTUAL_COMPOSE_SHA" != "$EXPECTED_COMPOSE_SHA" ]; then
  echo "compose.dist.yml SHA-256 mismatch ($ACTUAL_COMPOSE_SHA != $EXPECTED_COMPOSE_SHA)" >&2
  exit 1
fi

if [ "$DRY_RUN" = "true" ]; then
  if [ -n "$MANIFEST_FILE" ] && [ -f "$MANIFEST_FILE" ]; then
    for comp in api worker web admin portal gateway; do
      DIGEST_VAL="$(sed -n "s/.*\"${comp}\": \"\(sha256:[0-9a-f]\{64\}\)\".*/\1/p" "$MANIFEST_FILE" | head -n1)"
      if [ -z "$DIGEST_VAL" ]; then
        echo "Signed release descriptor is missing digest for ${comp}." >&2
        exit 1
      fi
    done
  fi
  echo "Dry-run installation checks succeeded for ${PLATFORM_OS}/${PLATFORM_ARCH} (non-mutating; ${INSTALL_DIR} untouched)."
  exit 0
fi

# 7. Configure .env idempotently (preserving existing secrets) + pin immutable image digests
ENV_FILE="${INSTALL_DIR}/.env"
if [ -f "$ENV_FILE" ]; then
  echo "Existing .env detected at $ENV_FILE; preserving existing secrets and configuration."
else
  umask 077
  cat > "$ENV_FILE" <<EOF
NODE_ENV=production
VIBRESS_VERSION=${RELEASE_VERSION}
SITE_URL=${SITE_URL}
ADMIN_ORIGIN=${SITE_URL}
PORTAL_ORIGIN=${SITE_URL}
POSTGRES_USER=vibress
POSTGRES_APP_USER=vibress_app
POSTGRES_WORKER_USER=vibress_worker
POSTGRES_DB=vibress
POSTGRES_PASSWORD=$(openssl rand -hex 24)
POSTGRES_APP_PASSWORD=$(openssl rand -hex 24)
POSTGRES_WORKER_PASSWORD=$(openssl rand -hex 24)
VIBRESS_ENCRYPTION_KEY=$(openssl rand -hex 32)
NEWSLETTER_UNSUBSCRIBE_SECRET=$(openssl rand -hex 32)
VIBRESS_SETUP_TOKEN=$(openssl rand -hex 32)
STORAGE_PROVIDER=local
STORAGE_LOCAL_ROOT=/repo/content/media
EOF
  chmod 600 "$ENV_FILE"
  echo "Generated secure .env at $ENV_FILE (mode 0600)."
fi

if [ -n "$MANIFEST_FILE" ] && [ -f "$MANIFEST_FILE" ]; then
  for comp in api worker web admin portal gateway; do
    DIGEST_VAL="$(sed -n "s/.*\"${comp}\": \"\(sha256:[0-9a-f]\{64\}\)\".*/\1/p" "$MANIFEST_FILE" | head -n1)"
    if [ -n "$DIGEST_VAL" ]; then
      VAR_NAME="VIBRESS_$(printf '%s' "$comp" | tr '[:lower:]' '[:upper:]')_DIGEST"
      if grep -q "^${VAR_NAME}=" "$ENV_FILE"; then
        sed -i.bak "s|^${VAR_NAME}=.*|${VAR_NAME}=${DIGEST_VAL}|" "$ENV_FILE" && rm -f "${ENV_FILE}.bak"
      else
        printf '%s=%s\n' "$VAR_NAME" "$DIGEST_VAL" >> "$ENV_FILE"
      fi
    fi
  done
  chmod 600 "$ENV_FILE"
fi

# 8. Pull immutable verified images, run migrations, and start stack
COMPOSE_FILE="${INSTALL_DIR}/compose.dist.yml"
if [ ! -f "$COMPOSE_FILE" ]; then
  COMPOSE_FILE="${INSTALL_DIR}/compose.prod.yml"
fi
if [ ! -f "$COMPOSE_FILE" ]; then
  echo "Missing compose.dist.yml or compose.prod.yml in $INSTALL_DIR." >&2
  exit 1
fi

docker compose -f "$COMPOSE_FILE" pull
docker compose -f "$COMPOSE_FILE" up -d postgres redis
docker compose -f "$COMPOSE_FILE" run --rm migrate
docker compose -f "$COMPOSE_FILE" up -d

echo "Vibress services started. Check health with: docker compose -f $COMPOSE_FILE ps"
echo "Access URL: $SITE_URL"
