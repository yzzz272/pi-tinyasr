#!/bin/sh
# Assemble all native runners and the runtime files declared in package.json.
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

node --input-type=module - "$work/package" <<'JS'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runnerFiles } from './platform.ts';

const root = process.argv[2];
// The artifact transfer drops executable bits. Missing runners must fail packaging.
for (const file of Object.values(runnerFiles)) chmodSync(join(root, file), 0o755);

// Git installs use the host Pi APIs and need no build scripts or dev dependencies.
const path = join(root, 'package.json');
const manifest = JSON.parse(readFileSync(path, 'utf8'));
delete manifest.devDependencies;
delete manifest.scripts;
writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
JS
TINYASR_TEST_PACKAGE="$work/package" node --test test/package.test.ts
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$work/package" .
