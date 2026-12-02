#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=24.22.1-0
archive="nodejs-mobile-android-${version}.zip"
base="https://github.com/fogtape/nodejs-mobile/releases/download/v${version}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl --fail --location --retry 3 "$base/$archive" -o "$tmp/$archive"
curl --fail --location --retry 3 "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"
(cd "$tmp"; grep -F "$archive" SHA256SUMS | sha256sum -c -)
unzip -q "$tmp/$archive" -d "$tmp/extracted"
lib="$(find "$tmp/extracted" -type f -path '*/arm64-v8a/libnode.so' -print -quit)"
header="$(find "$tmp/extracted" -type f -name node.h -print -quit)"
test -n "$lib" && test -n "$header"
rm -rf android/app/libnode android/app/src/main/assets/reader-bundle
mkdir -p android/app/libnode/bin/arm64-v8a android/app/libnode/include/node android/app/src/main/assets/reader-bundle/android
cp "$lib" android/app/libnode/bin/arm64-v8a/
cp -R "$(dirname "$header")/." android/app/libnode/include/node/
cp -R src android/app/src/main/assets/reader-bundle/
cp package.json android/app/src/main/assets/reader-bundle/
cp android/server.mjs android/start-reader.mjs android/login-flow.mjs android/native-login.mjs android/app/src/main/assets/reader-bundle/android/
cp -R android/web android/app/src/main/assets/reader-bundle/android/
