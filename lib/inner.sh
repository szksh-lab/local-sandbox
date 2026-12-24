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

# On Linux srt passes the password of the proxy on the command line of ssh, which
# other users can read. SSH remotes do not work in the sandbox anyway.
[[ ${GIT_SSH_COMMAND:-} != *proxyauth=* ]] || unset GIT_SSH_COMMAND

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

# The cleanup process (reaper.pl), before the command: it ends the processes
# of this sandbox when the launcher says so. fd 3 is its socket to the
# launcher. It returns once ready; a failure leaves the command to run (the
# launcher warns). By absolute paths, with no environment: the sandbox can
# write directories in PATH.
if [ -n "${SBX_LAUNCHER_PID:-}" ] && { : >&3; } 2>/dev/null; then
  /usr/bin/env -i /usr/bin/perl "$lib_dir/reaper.pl" "$SBX_LAUNCHER_PID" "${SBX_MARKER:-}" </dev/null >/dev/null 2>&1 || true
fi
unset SBX_LAUNCHER_PID SBX_MARKER
exec 3>&-

# nohup sbx ...: the command starts with SIGHUP ignored, as with nohup
# outside the sandbox (the launcher's child gets the default). After the
# cleanup process, which ignores it by itself.
if [ "${SBX_NOHUP:-}" = 1 ]; then
  trap '' HUP
fi
unset SBX_NOHUP

exec "$@"
