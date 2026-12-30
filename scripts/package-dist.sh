#!/bin/sh
# Package the built Apple Silicon runner and the runtime files declared in package.json.
set -eu
archive=${1:?Usage: sh scripts/package-dist.sh OUTPUT.tgz}
case "$archive" in
  /*) ;;
  *) archive="$PWD/$archive" ;;
esac
cd "$(dirname "$0")/.."

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
npm pack --pack-destination "$work"
tar -xzf "$work"/pi-tinyasr-*.tgz -C "$work"

# Git installs use the host Pi APIs and need no build scripts or dev dependencies.
node --input-type=module - "$work/package/package.json" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const path = process.argv[2];
const manifest = JSON.parse(readFileSync(path, 'utf8'));
delete manifest.devDependencies;
delete manifest.scripts;
writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
JS

runner="$work/package/bin/pi-tinyasr-runner"
test -x "$runner"
test "$(lipo -archs "$runner")" = arm64
TINYASR_TEST_PACKAGE="$work/package" node --test test/package.test.ts
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$work/package" .
