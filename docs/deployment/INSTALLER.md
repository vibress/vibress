# Vibress One-Command Installer (Phase 17)

`scripts/install.sh` provides a single-entrypoint, idempotent production installation
without requiring a source clone or local compilation.

## Usage

```bash
bash scripts/install.sh --dir /opt/vibress --site-url https://press.example.org --non-interactive
```

## Security & Reliability Guarantees

- **Platform & Prerequisite Checks**: Detects `linux`/`darwin` and `amd64`/`arm64`, verifies Docker Engine + Compose v2, OpenSSL, disk space, and memory before mutating state.
- **Artifact & Signature Verification**: Supports SHA-256 `SHA256SUMS` verification (`--checksums`) and Cosign signature enforcement (`--verify-signatures`).
- **Secret Hygiene**: Generates 24–32 byte cryptographic secrets via `openssl rand -hex` into `.env` with `chmod 600`.
- **Idempotency & Concurrency Lock**: Uses `.vibress-install.lock` (`noclobber`) and preserves existing `.env` and persistent volumes on repeat runs.
- **Zero Silent Host Mutation**: Never modifies firewall rules, installs privileged system packages, or embeds credentials.
