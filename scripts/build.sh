#!/bin/bash
# Build the release archive (macOS arm64).
#
#   scripts/build.sh [<version>]    (default: v0.0.0-<commit>)
#
# It writes dist/local-sandbox_darwin_arm64.tar.gz, its checksum, and the
# extracted dist/local-sandbox. Run `bun install --frozen-lockfile` before.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

version=${1:-v0.0.0-$(git rev-parse HEAD)}
[[ $version =~ ^v[0-9][0-9A-Za-z.+-]{0,99}$ ]] || {
  echo "unexpected version: $version" >&2
  exit 1
}

name=local-sandbox_darwin_arm64
out=dist/local-sandbox
rm -rf dist
mkdir -p "$out"/{bin,lib,libexec,licenses}

# Never read .env or bunfig.toml of the directory it is started in: a preload
# in bunfig.toml would run outside the sandbox.
bun build --compile --target=bun-darwin-arm64 \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --define LOCAL_SANDBOX_COMPILED=true \
  lib/main.mjs --outfile "$out/libexec/local-sandbox"
clang -O2 -Wall -Werror -arch arm64 -mmacosx-version-min=13.0 -o "$out/libexec/sandbox-check" lib/sandbox-check.c
clang -O2 -Wall -Werror -arch arm64 -mmacosx-version-min=13.0 -o "$out/libexec/pty-session" lib/pty-session.c
codesign --verify "$out/libexec/local-sandbox"
codesign --verify "$out/libexec/sandbox-check"
codesign --verify "$out/libexec/pty-session"

cp bin/sclaude bin/sbx bin/sbx-ps "$out/bin/"
cp lib/start.sh lib/inner.sh lib/reaper.pl lib/gh lib/gpg-sign "$out/lib/"
cp node_modules/@anthropic-ai/sandbox-runtime/vendor/java-proxy-agent/srt-proxy-agent.jar "$out/lib/"
cp node_modules/node-pty/prebuilds/darwin-arm64/pty.node "$out/lib/"
codesign --verify "$out/lib/pty.node"
cp config.json README.md LICENSE "$out/"
printf '%s\n' "$version" >"$out/VERSION"

# The licenses of the bundled packages and Bun.
while IFS= read -r pkg; do
  dir=$(dirname "$pkg")
  found=
  for f in "$dir"/[Ll][Ii][Cc][Ee][Nn][Ss][Ee]* "$dir"/NOTICE*; do
    [ -f "$f" ] || continue
    mkdir -p "$out/licenses/${dir#node_modules/}"
    cp "$f" "$out/licenses/${dir#node_modules/}/"
    found=1
  done
  [ -n "$found" ] || {
    echo "no license file in $dir" >&2
    exit 1
  }
done < <(find node_modules -mindepth 2 -maxdepth 3 -name package.json -not -path '*/.bin/*' | grep -E '^node_modules/(@[^/]+/)?[^/@]+/package\.json$' | sort)
mkdir -p "$out/licenses/bun"
curl -fsSL --retry 5 -o "$out/licenses/bun/LICENSE.md" \
  "https://raw.githubusercontent.com/oven-sh/bun/refs/tags/bun-v$(bun --version)/LICENSE.md"

tar -C dist -czf "dist/$name.tar.gz" local-sandbox
(cd dist && shasum -a 256 "$name.tar.gz" >"local-sandbox_checksums.txt")
echo "built dist/$name.tar.gz ($version)"
