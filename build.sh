#!/bin/sh
# Builds sourcefed with the Tack pinned here into the folder given: ./build.sh OUT. Needs Blood and a C compiler.
set -eu
version=v0.2.0
mkdir -p "$1"
out=$(cd "$1" && pwd)
cd "$(dirname "$0")"

case $(uname -s) in Darwin) system=macos ;; *) system=linux ;; esac
case $(uname -m) in arm64 | aarch64) system=$system-arm64 ;; *) system=$system-x86_64 ;; esac
file=tack-$system.tar.gz
curl -fsSL --retry 3 -o "$out/$file" "https://github.com/wrkhse/tack/releases/download/$version/$file"
grep "  $file\$" tack.sha256 >"$out/sum"
(cd "$out" && if command -v sha256sum >/dev/null; then sha256sum -c sum; else shasum -a 256 -c sum; fi)
rm -rf "$out/tack" "$out/lib"
tar -xzf "$out/$file" -C "$out" --strip-components=1

"$out/tack" build sourcefed
# macOS kills a program that was written over while it ran, so this is a new file.
rm -f "$out/sourcefed"
cp sourcefed/build/sourcefed "$out/sourcefed"
