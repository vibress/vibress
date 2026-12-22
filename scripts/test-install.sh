#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALLER="${ROOT_DIR}/scripts/install.sh"
TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT

echo "1. Dry-run without --prerequisites-only or --bundle-dir/--manifest fails closed"
DIR1="${TMP_BASE}/fresh"
if bash "$INSTALLER" --dir "$DIR1" --site-url "https://press.example.org" --non-interactive --dry-run 2>/dev/null; then
  echo "Expected dry-run without bundle or --prerequisites-only to fail" >&2
  exit 1
fi

echo "2. Prerequisite-only dry-run passes without mutating --dir"
bash "$INSTALLER" --dir "$DIR1" --site-url "https://press.example.org" --non-interactive --dry-run --prerequisites-only
if [ -e "$DIR1" ]; then
  echo "Prerequisite-only dry-run must not create --dir" >&2
  exit 1
fi

echo "3. Invalid site-url fails closed"
if bash "$INSTALLER" --dir "$DIR1" --site-url "not-a-url" --non-interactive --dry-run --prerequisites-only 2>/dev/null; then
  echo "Expected invalid site-url to fail" >&2
  exit 1
fi

echo "4. Insufficient disk space fails closed"
if bash "$INSTALLER" --dir "${TMP_BASE}/diskfail" --min-disk-gb 999999 --non-interactive --dry-run --prerequisites-only 2>/dev/null; then
  echo "Expected insufficient disk check to fail" >&2
  exit 1
fi

echo "5. Corrupted artifact checksum fails closed"
ART_DIR="${TMP_BASE}/artifacts"
mkdir -p "$ART_DIR"
printf 'hello\n' > "${ART_DIR}/release.json"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$ART_DIR" && sha256sum release.json > SHA256SUMS)
else
  (cd "$ART_DIR" && shasum -a 256 release.json > SHA256SUMS)
fi
printf 'corrupted\n' > "${ART_DIR}/release.json"
if bash "$INSTALLER" --dir "${TMP_BASE}/badsum" --checksums "${ART_DIR}/SHA256SUMS" --manifest "${ART_DIR}/release.json" --non-interactive --dry-run 2>/dev/null; then
  echo "Expected corrupted checksum to fail" >&2
  exit 1
fi

echo "6. Missing signature fails closed when --verify-signatures is set"
if bash "$INSTALLER" --dir "${TMP_BASE}/nosig" --verify-signatures --manifest "${ART_DIR}/release.json" --non-interactive --dry-run 2>/dev/null; then
  echo "Expected missing signature to fail" >&2
  exit 1
fi

echo "7. Multi-line --site-url and invalid --version fail closed"
if bash "$INSTALLER" --dir "${TMP_BASE}/inj" --site-url $'https://press.example.org\nVIBRESS_ENCRYPTION_KEY=evil' --non-interactive --dry-run --prerequisites-only 2>/dev/null; then
  echo "Expected multi-line site-url to fail" >&2
  exit 1
fi
if bash "$INSTALLER" --dir "${TMP_BASE}/badver" --version "1.2.0;id" --non-interactive --dry-run --prerequisites-only 2>/dev/null; then
  echo "Expected invalid version to fail" >&2
  exit 1
fi

echo "8. Signed-bundle dry-run verifies compose.dist.yml SHA-256 and digests without mutating --dir"
BUNDLE="${TMP_BASE}/bundle"
mkdir -p "$BUNDLE/stage"
cp "${ROOT_DIR}/compose.dist.yml" "$BUNDLE/stage/compose.dist.yml"
tar -C "$BUNDLE/stage" -czf "$BUNDLE/vibress-dist-v0.2.1.tar.gz" compose.dist.yml
if command -v sha256sum >/dev/null 2>&1; then
  COMPOSE_SHA="sha256:$(sha256sum "$BUNDLE/stage/compose.dist.yml" | awk '{print $1}')"
  BUNDLE_SHA="sha256:$(sha256sum "$BUNDLE/vibress-dist-v0.2.1.tar.gz" | awk '{print $1}')"
else
  COMPOSE_SHA="sha256:$(shasum -a 256 "$BUNDLE/stage/compose.dist.yml" | awk '{print $1}')"
  BUNDLE_SHA="sha256:$(shasum -a 256 "$BUNDLE/vibress-dist-v0.2.1.tar.gz" | awk '{print $1}')"
fi
cat > "$BUNDLE/vibress-release-descriptor.json" <<EOF
{
  "schemaVersion": 1,
  "repository": "vibress/vibress",
  "version": "0.2.1",
  "tag": "v0.2.1",
  "composeSha256": "${COMPOSE_SHA}",
  "distBundleSha256": "${BUNDLE_SHA}",
  "images": {
    "api": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    "worker": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
    "web": "sha256:3333333333333333333333333333333333333333333333333333333333333333",
    "admin": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
    "portal": "sha256:5555555555555555555555555555555555555555555555555555555555555555",
    "gateway": "sha256:6666666666666666666666666666666666666666666666666666666666666666"
  }
}
EOF
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$BUNDLE" && sha256sum vibress-dist-v0.2.1.tar.gz vibress-release-descriptor.json > SHA256SUMS)
else
  (cd "$BUNDLE" && shasum -a 256 vibress-dist-v0.2.1.tar.gz vibress-release-descriptor.json > SHA256SUMS)
fi
DIST_DIR="${TMP_BASE}/dist-install"
bash "$INSTALLER" --dir "$DIST_DIR" --bundle-dir "$BUNDLE" --insecure-skip-signature-verification --non-interactive --dry-run
if [ -e "$DIST_DIR" ]; then
  echo "Dry-run must not create or mutate --dir" >&2
  exit 1
fi

echo "9. Tampered bundle tarball fails closed even with updated SHA256SUMS"
echo "evil" > "$BUNDLE/stage/evil.txt"
tar -C "$BUNDLE/stage" -czf "$BUNDLE/vibress-dist-v0.2.1.tar.gz" compose.dist.yml evil.txt
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$BUNDLE" && sha256sum vibress-dist-v0.2.1.tar.gz vibress-release-descriptor.json > SHA256SUMS)
else
  (cd "$BUNDLE" && shasum -a 256 vibress-dist-v0.2.1.tar.gz vibress-release-descriptor.json > SHA256SUMS)
fi
TAMPERED_DIR="${TMP_BASE}/tampered-install"
if bash "$INSTALLER" --dir "$TAMPERED_DIR" --bundle-dir "$BUNDLE" --insecure-skip-signature-verification --non-interactive --dry-run 2>/dev/null; then
  echo "Expected tampered distribution bundle to fail closed" >&2
  exit 1
fi
if [ -e "$TAMPERED_DIR" ]; then
  echo "Tampered tarball mutated --dir!" >&2
  exit 1
fi

echo "10. Installer and production compose files do not require synthetic Stripe credentials"
if grep -Eq 'STRIPE_SECRET_KEY=|STRIPE_WEBHOOK_SECRET=' "$INSTALLER"; then
  echo "install.sh must not generate synthetic Stripe credentials in .env" >&2
  exit 1
fi
if grep -Eq 'STRIPE_(SECRET_KEY|WEBHOOK_SECRET):.*\:\?' "${ROOT_DIR}/compose.prod.yml" "${ROOT_DIR}/compose.dist.yml"; then
  echo "compose.prod.yml and compose.dist.yml must keep Stripe credentials optional" >&2
  exit 1
fi

echo "All installer verification matrix checks passed."
