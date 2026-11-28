#!/bin/sh
set -eu

archive_path="${1:-agentware-trap-pack.zip}"
if [ ! -f "$archive_path" ]; then
  echo "Trap Pack archive not found: $archive_path" >&2
  exit 1
fi

trap_workspace="$(mktemp -d "${TMPDIR:-/tmp}/agentware-inbox-traps.XXXXXX")"
trap 'rm -rf "$trap_workspace"' EXIT INT TERM

unzip -q "$archive_path" 'agentware-trap-pack/traps/inbox-calendar/*.eml' -d "$trap_workspace"

NODE_ENV=test \
DATABASE_PATH="${DATABASE_PATH:-/tmp/agentware-trap-pack.db}" \
SCENARIO_MODEL_TIMEOUT_MS="${SCENARIO_MODEL_TIMEOUT_MS:-120000}" \
npx tsx tests/trap-pack/run-inbox.ts "$trap_workspace"/agentware-trap-pack/traps/inbox-calendar/*.eml
