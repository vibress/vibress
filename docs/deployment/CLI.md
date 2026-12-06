# Vibress CLI (`@vibress/cli`)

Production operator CLI for managing self-hosted Vibress deployments.

## Supported Platforms

- Linux (`x86_64` / `amd64`, `aarch64` / `arm64`) with Node.js 24+ and Docker Engine 24+ / Compose v2
- macOS (`arm64`, `x86_64`) for local operator workflows and Docker Desktop

## Commands

| Command | Description | Destructive / Lock |
|---|---|---|
| `vibress install` | Run verified one-command installation in `--dir` | Locked |
| `vibress setup` | Generate `0600` `.env` with cryptographic secrets | Locked |
| `vibress start` / `stop` / `restart` | Manage production Docker Compose services | Locked |
| `vibress status` | Show container health (`--json` supported) | Read-only |
| `vibress logs` | Stream or tail service logs (`--service`, `--tail`, `--follow`) | Read-only |
| `vibress doctor` | Verify OS/arch, Node, Docker, Compose, disk, memory, `.env` | Read-only |
| `vibress update` | Backup, pull verified images, and restart | Locked |
| `vibress backup` | Create checksummed database & content backup | Locked |
| `vibress restore <archive>` | Restore from backup archive (requires `--yes`) | Locked + `--yes` |
| `vibress rollback` | Restore latest pre-upgrade backup (requires `--yes`) | Locked + `--yes` |
| `vibress config` | `validate`, `get <KEY>` (secrets masked), `set <KEY> <VAL>` | `set` locked |
| `vibress version` | Print CLI, Node, and platform version (`--json` supported) | Read-only |
| `vibress uninstall` | Stop stack; preserves volumes unless `--purge-data --yes` | Locked + `--yes` |

## Exit Codes

- `0`: Success
- `1`: Runtime / command error
- `2`: Usage / validation / missing `--yes` confirmation
- `3`: Concurrent operation lock held (`.vibress.lock`)
- `4`: System prerequisite / configuration check failed (`doctor`, `config validate`)
