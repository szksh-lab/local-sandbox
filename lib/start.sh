#!/bin/bash
# Shared start-up of sclaude and sbx (outside the sandbox).
# Usage: start.sh <claude|exec> [-C <dir>] [args...]
# Runs only from an approved copy under ~/.local/state/local-sandbox/installed/.
set -euo pipefail

die() {
  echo "sandbox: $*" >&2
  exit 1
}

mode=$1
shift

state="$HOME/.local/state/local-sandbox"
self=$(/bin/realpath "${BASH_SOURCE[0]}") || die "cannot resolve the script path"
root=$(dirname "$(dirname "$self")")
installed=$(cd "$state/installed" 2>/dev/null && pwd -P) ||
  die "no approved copy. Install it with sbx-approve (see local-sandbox/README.md)"

# 1. The launcher must be an approved copy: installed/<name>/ exactly.
[ "$(dirname "$root")" = "$installed" ] ||
  die "$root is not an approved copy under $installed. Run the commands linked from $state/current (see README)"

# 2. Its files must be its own, not links out of it.
for f in aqua.yaml config.json lib node_modules package.json; do
  [ "$(/bin/realpath "$root/$f")" = "$root/$f" ] || die "$root/$f points outside the approved copy"
done
while IFS= read -r -d '' link; do
  target=$(/bin/realpath "$link" 2>/dev/null) || die "broken symlink in the approved copy: $link"
  case $target in
  "$root"/*) ;;
  *) die "symlink out of the approved copy: $link" ;;
  esac
done < <(/usr/bin/find "$root" -type l -print0)

share="$HOME/.local/share/local-sandbox"

# 3. node, from PATH without the directories the sandbox writes (the found
# path is run as it is: aqua's proxy picks the version of the approved
# aqua.yaml by the name and the cwd).
node=
IFS=: read -ra path_dirs <<<"${PATH-}"
for d in ${path_dirs[@]+"${path_dirs[@]}"}; do
  case $d in /*) ;; *) continue ;; esac
  [ -f "$d/node" ] && [ -x "$d/node" ] || continue
  dir_real=$(/bin/realpath "$d" 2>/dev/null) || continue
  node_real=$(/bin/realpath "$d/node" 2>/dev/null) || continue
  ok=1
  for p in "$dir_real" "$node_real"; do
    case $p in
    "$share" | "$share"/* | /tmp/claude | /tmp/claude/* | /private/tmp/claude | /private/tmp/claude/*) ok= ;;
    esac
  done
  if [ -n "$ok" ]; then
    node=$d/node
    break
  fi
done
[ -n "$node" ] || die "node is not found in PATH (directories the sandbox writes are skipped)"

# The CA certificates of caCerts, for the proxy's upstream TLS and the sandbox.
# This also checks the config.
ca="$state/corp-ca.pem"
(cd "$root" && "$node" lib/collect-ca.mjs "$ca") || exit 1
if [ -s "$ca" ]; then
  export NODE_EXTRA_CA_CERTS="$ca"
else
  unset NODE_EXTRA_CA_CERTS
fi

# 4. The directory to start in. Outside (this shell and the user's) never
# enters the directories the sandbox writes: the sandbox's repos are given
# with -C, as the first argument, and nothing here cd's into them.
repos="$share/repos/github.com"
if [ "${1-}" = -C ]; then
  [ $# -ge 2 ] || die "-C needs a directory"
  workdir=$(/bin/realpath "$2") || die "cannot resolve $2"
  case $workdir in
  "$repos"/*) ;;
  *) die "-C takes a directory under $repos (the sandbox's repos), not $workdir. Elsewhere, cd there and start without -C" ;;
  esac
  [ -d "$workdir" ] || die "$workdir is not a directory"
  shift 2
else
  workdir=$(/bin/realpath "$PWD") || die "cannot resolve the current directory"
  case $workdir in
  "$share" | "$share"/*)
    die "do not cd into $share outside the sandbox (the sandbox writes there). Start with -C <dir> for the sandbox's repos" ;;
  esac
fi

# The descriptors this script got from its caller beyond stdio are not passed
# on: one open on the user's terminal would reach the sandbox (node does not
# close every one when it starts a process). 255 is the one bash reads this
# script from (close-on-exec): closing it would end the script here.
# bash 3.2 has no {var}>&-, hence eval.
for fd_path in /dev/fd/*; do
  fd=${fd_path##*/}
  case $fd in
  0 | 1 | 2 | 255 | *[!0-9]*) continue ;;
  esac
  eval "exec $fd>&-"
done

# 5. Run the launcher.
export SBX_WORKDIR="$workdir"
cd "$root"
case $mode in
claude)
  exec "$node" lib/launcher.mjs --mode=claude -- "$@"
  ;;
exec)
  exec "$node" lib/launcher.mjs --mode=exec -- "$@"
  ;;
*) die "unknown mode: $mode" ;;
esac
