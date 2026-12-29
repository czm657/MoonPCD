#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || $(uname -ms) != "Linux x86_64" ]]; then
  echo "usage on Linux x86-64: bash tools/install-ci-moonbit.sh NEW_DIRECTORY [ARCHIVE_DIRECTORY]" >&2
  exit 1
fi
if [[ -e "$1" || -L "$1" ]]; then
  echo "MoonBit destination already exists: $1" >&2
  exit 1
fi

version='1.0.0-rc3%2B59b6157b9'
base='https://cli.moonbitlang.com'
if [[ $# == 2 ]]; then
  archives=$2
else
  archives=$(mktemp -d)
  trap 'rm -f -- "$archives/moonbit-linux-x86_64.tar.gz" "$archives/core.tar.gz"; rmdir -- "$archives"' EXIT
  curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' \
    "$base/binaries/$version/moonbit-linux-x86_64.tar.gz" -o "$archives/moonbit-linux-x86_64.tar.gz"
  curl -fsSL --retry 3 --proto '=https' --proto-redir '=https' \
    "$base/cores/core-$version.tar.gz" -o "$archives/core.tar.gz"
fi
(
  cd "$archives"
  sha256sum --check --strict <<'SUMS'
578dae6dfa7abb5d2a3e7c5072457daeacfeb0ae025623a987a576d43cc10e74  moonbit-linux-x86_64.tar.gz
29b5deb23d0deee17dfac59f71a68e74df41d5c6fc3a94a8029a50404c88c5e8  core.tar.gz
SUMS
)

mkdir -- "$1"
moon_home=$(cd "$1" && pwd -P)
tar -xzf "$archives/moonbit-linux-x86_64.tar.gz" -C "$moon_home"
mkdir -p "$moon_home/lib"
tar -xzf "$archives/core.tar.gz" -C "$moon_home/lib"
chmod +x "$moon_home"/bin/* "$moon_home/bin/internal/tcc"
MOON_HOME="$moon_home" PATH="$moon_home/bin:$PATH" \
  "$moon_home/bin/moon" -C "$moon_home/lib/core" bundle --warn-list -a --target native
