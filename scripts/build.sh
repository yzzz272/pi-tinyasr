#!/bin/sh
# Compatibility entry point for existing source builds.
set -eu
exec node "$(dirname "$0")/build.mjs" "$@"
