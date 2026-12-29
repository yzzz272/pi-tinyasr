#!/bin/sh
# Fetch only the upstream library. The full Git repository includes >1 GB of models.
set -eu
cd "$(dirname "$0")/.."
rev=c2e03f26442ab2e4b9e14c3919a85eede2f86d84
vendor=runner/vendor/tinyasr

if [ "$(uname -sm)" != "Darwin arm64" ]; then
  echo 'This version requires a native Apple Silicon shell.' >&2
  exit 1
fi

if ! test -f "$vendor/revision" || ! grep -qx "$rev" "$vendor/revision"; then
  mkdir -p runner/vendor
  tmp=$(mktemp -d runner/vendor/build.XXXXXX)
  trap 'rm -rf "$tmp"' EXIT
  git init -q "$tmp"
  git -C "$tmp" remote add origin https://github.com/dkaraush/tinyasr.git
  git -C "$tmp" fetch --filter=blob:none --depth=1 origin "$rev"
  git -C "$tmp" checkout -q "$rev" -- Cargo.toml LICENSE src
  rm -rf "$tmp/.git"
  echo "$rev" > "$tmp/revision"
  rm -rf "$vendor"
  mv "$tmp" "$vendor"
fi

echo '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13  runner/assets/silero_vad.onnx.gz' | shasum -a 256 -c -
cargo build --release --locked --manifest-path runner/Cargo.toml --target-dir runner/target
mkdir -p bin
install -m 755 runner/target/release/pi-tinyasr-runner bin/pi-tinyasr-runner
