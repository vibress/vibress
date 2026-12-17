#!/usr/bin/env bash
set -Eeuo pipefail

# Deprecated compatibility wrapper. Use ./scripts/restore.sh directly.
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

echo "Warning: scripts/restore-database.sh is deprecated; delegating to scripts/restore.sh." >&2

exec "${SCRIPT_DIR}/restore.sh" "$@"
