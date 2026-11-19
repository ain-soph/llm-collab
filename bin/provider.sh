#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
exec "${NODE_BIN:-node}" "$root/src/provider.mjs" "$(basename -- "$0")" "$@"
