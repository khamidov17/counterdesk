#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 path/to/counterdesk-mcp-VERSION.tgz" >&2
  exit 2
fi

archive=$(realpath "$1")
repo=$(cd "$(dirname "$0")/.." && pwd)
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT

npm install --prefix "$consumer" --cache "$consumer/cache" --offline \
  --ignore-scripts --no-audit --no-fund "$archive"
COUNTERDESK_MCP_TEST_BIN="$consumer/node_modules/.bin/counterdesk-mcp" \
  node --test --test-name-pattern='official MCP client' "$repo/packages/mcp/test/client.test.mjs"
