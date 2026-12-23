#!/bin/bash
# The first process inside the sandbox. It sets up git and exec's the command.
set -eu

# The launcher runs srt's command outside with a fixed PATH and passes the
# sandbox's PATH here.
if [ -z "${SBX_PATH:-}" ]; then
  echo "sandbox: SBX_PATH is not set" >&2
  exit 1
fi
export PATH=$SBX_PATH
unset SBX_PATH

lib_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

# Append to GIT_CONFIG_* (srt may already use them).
n=${GIT_CONFIG_COUNT:-0}
add_git_config() {
  export "GIT_CONFIG_KEY_$n=$1" "GIT_CONFIG_VALUE_$n=$2"
  n=$((n + 1))
}
# No credential helper: the proxy adds the token.
add_git_config credential.helper ""
# Signing is delegated to the launcher; commit.gpgsign and user.signingkey stay as they are.
add_git_config gpg.program "$lib_dir/gpg-sign"
export GIT_CONFIG_COUNT=$n

exec "$@"
