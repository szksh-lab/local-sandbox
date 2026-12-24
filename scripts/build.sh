#!/bin/bash
# Build the release archive of the machine it runs on (macOS arm64, Linux x64
# or arm64).
#
#   scripts/build.sh [<version>]    (default: v0.0.0-<commit>)
#
# It writes dist/local-sandbox_<os>_<arch>.tar.gz, its checksum, and the
# extracted dist/local-sandbox. Run `bun install --frozen-lockfile` before, and
# on Linux scripts/build-pty.sh.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

version=${1:-v0.0.0-$(git rev-parse HEAD)}
[[ $version =~ ^v[0-9][0-9A-Za-z.+-]{0,99}$ ]] || {
  echo "unexpected version: $version" >&2
  exit 1
}

case $(uname -s)-$(uname -m) in
Darwin-arm64) os=darwin arch=arm64 cpu=arm64 ;;
Linux-x86_64) os=linux arch=amd64 cpu=x64 ;;
Linux-aarch64) os=linux arch=arm64 cpu=arm64 ;;
*)
  echo "unsupported machine: $(uname -s) $(uname -m)" >&2
  exit 1
  ;;
esac
name=local-sandbox_${os}_$arch
out=dist/local-sandbox
rm -rf dist
mkdir -p "$out"/{bin,lib,libexec,licenses}

# Never read .env or bunfig.toml of the directory it is started in: a preload
# in bunfig.toml would run outside the sandbox.
bun build --compile --target="bun-$os-$cpu" \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --define LOCAL_SANDBOX_COMPILED=true \
  lib/main.mjs --outfile "$out/libexec/local-sandbox"
srt=node_modules/@anthropic-ai/sandbox-runtime
if [ "$os" = darwin ]; then
  clang -O2 -Wall -Werror -arch arm64 -mmacosx-version-min=13.0 -o "$out/libexec/sandbox-check" lib/sandbox-check.c
  clang -O2 -Wall -Werror -arch arm64 -mmacosx-version-min=13.0 -o "$out/libexec/pty-session" lib/pty-session.c
  cp lib/reaper.pl "$out/lib/"
  cp node_modules/node-pty/prebuilds/darwin-arm64/pty.node "$out/lib/"
  codesign --verify "$out/libexec/local-sandbox"
  codesign --verify "$out/libexec/sandbox-check"
  codesign --verify "$out/libexec/pty-session"
  codesign --verify "$out/lib/pty.node"
else
  # Static: they do not depend on the libraries of the machine.
  for f in outer-session inner-session socat-session; do
    gcc -O2 -Wall -Wextra -Werror -static -o "$out/libexec/$f" "lib/$f.c"
  done
  cp "$srt/vendor/seccomp/$cpu/apply-seccomp" "$out/libexec/"
  chmod 755 "$out/libexec/apply-seccomp"
  cp node_modules/node-pty/build/Release/pty.node "$out/lib/"
fi

cp bin/sclaude bin/sbx bin/sbx-ps "$out/bin/"
cp lib/start.sh lib/inner.sh lib/gh lib/gpg-sign "$out/lib/"
cp "$srt/vendor/java-proxy-agent/srt-proxy-agent.jar" "$out/lib/"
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
(cd dist && shasum -a 256 "$name.tar.gz" >"${name}_checksums.txt")
echo "built dist/$name.tar.gz ($version)"
