#!/usr/bin/env bash
set -Eeuo pipefail

# Deprecated compatibility wrapper. Use ./scripts/backup.sh directly.
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

echo "Warning: scripts/backup-database.sh is deprecated; delegating to scripts/backup.sh." >&2

if [ $# -eq 0 ] && [ -n "${BACKUP_DIR:-}" ]; then
  exec "${SCRIPT_DIR}/backup.sh" "${BACKUP_DIR}"
fi

if [ -n "${BACKUP_DIR:-}" ] && [ -z "${BACKUP_DIR_DEFAULT:-}" ]; then
  export BACKUP_DIR_DEFAULT="${BACKUP_DIR}"
fi

exec "${SCRIPT_DIR}/backup.sh" "$@"
