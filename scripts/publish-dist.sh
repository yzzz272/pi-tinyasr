#!/bin/sh
# Publish an unpacked runtime bundle without switching branches or touching the checkout.
set -eu
archive=${1:?Usage: sh scripts/publish-dist.sh PACKAGE.tgz SOURCE_SHA}
source_sha=${2:?Missing source commit}
git_dir=$(git rev-parse --absolute-git-dir)
main=$(git ls-remote --exit-code origin refs/heads/main)
if [ "${main%%[[:space:]]*}" != "$source_sha" ]; then
  echo "Source commit is no longer the head of main; skipping publication."
  exit 0
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/package"
tar -xzf "$archive" -C "$work/package"
test -f "$work/package/package.json"
test -x "$work/package/bin/pi-tinyasr-runner"

# Use a temporary Git index so each dist commit contains only the bundle.
export GIT_INDEX_FILE="$work/index"
git -C "$work/package" --git-dir="$git_dir" --work-tree=. add -f --all
git -C "$work/package" --git-dir="$git_dir" --work-tree=. add --chmod=+x -- 'bin/pi-tinyasr-runner*'
tree=$(git write-tree)

set --
if git ls-remote --exit-code origin refs/heads/dist > /dev/null; then
  git fetch --depth=1 --no-tags origin refs/heads/dist
  parent=$(git rev-parse FETCH_HEAD)
  if [ "$(git rev-parse "$parent^{tree}")" = "$tree" ]; then
    echo "Distribution is already up to date."
    exit 0
  fi
  set -- -p "$parent"
else
  status=$?
  # ls-remote exits 2 for a missing ref; do not hide authentication or network failures.
  [ "$status" -eq 2 ] || exit "$status"
fi

commit=$(git -c user.name='github-actions[bot]' \
  -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit-tree "$tree" "$@" -m "Distribute pi-tinyasr" -m "Source-Commit: $source_sha")
git push origin "$commit:refs/heads/dist"
