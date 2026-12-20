#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bun install --frozen-lockfile
bun run build

bin="$HOME/.local/bin"
mkdir -p "$bin"
ln -sf "$PWD/dist/tabsmith" "$bin/tabsmith"

data="${TABSMITH_DATA_DIR:-$HOME/.local/share/tabsmith}"
mkdir -p "$data"
ln -sfn "$PWD/extension" "$data/extension"
echo "installed $bin/tabsmith"
echo "make sure $bin is on your PATH"
