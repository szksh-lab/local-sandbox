#!/bin/bash
# Linux: build the native module of node-pty, which has no prebuilt one for
# Linux, from the source in node_modules (pinned by bun.lock). It needs g++.
#
#   scripts/build-pty.sh
#
# It writes node_modules/node-pty/build/Release/pty.node. Not with node-gyp,
# which would have to be installed: this is one file, and it needs only the
# headers of Node-API, whose ABI does not change with the version of Node.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

version=v24.24.0
sha256=5e9405ddbc35b4272cea7c6a45065eb446d88793dc0a4ff8756a91af82c472a5

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 5 -o "$tmp/headers.tar.gz" "https://nodejs.org/dist/$version/node-$version-headers.tar.gz"
printf '%s  %s\n' "$sha256" "$tmp/headers.tar.gz" | sha256sum --check --quiet
tar -xzf "$tmp/headers.tar.gz" -C "$tmp"

out=node_modules/node-pty/build/Release
mkdir -p "$out"
# The settings of node-pty's binding.gyp and node-addon-api's except.gypi.
g++ -std=c++20 -shared -fPIC -O2 -Wall -D_FORTIFY_SOURCE=2 -fexceptions \
  -DNODE_GYP_MODULE_NAME=pty -DNAPI_CPP_EXCEPTIONS -DBUILDING_NODE_EXTENSION \
  -I "$tmp/node-$version/include/node" -I node_modules/node-addon-api \
  -static-libstdc++ -static-libgcc \
  -o "$out/pty.node" node_modules/node-pty/src/unix/pty.cc -lutil
echo "built $out/pty.node"
