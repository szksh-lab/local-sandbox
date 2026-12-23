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

# 3. The CA of the corporate TLS interception, for the proxy's upstream TLS.
ca="$state/corp-ca.pem"
tmp_ca=$(/usr/bin/mktemp "$state/corp-ca.XXXXXX")
# The names of the CA certificates in the System keychain (none by default).
ca_names=()
for name in ${ca_names[@]+"${ca_names[@]}"}; do
  /usr/bin/security find-certificate -a -c "$name" -p /Library/Keychains/System.keychain >>"$tmp_ca" 2>/dev/null || true
done
mv -f "$tmp_ca" "$ca"
if [ -s "$ca" ]; then
  export NODE_EXTRA_CA_CERTS="$ca"
else
  unset NODE_EXTRA_CA_CERTS
fi

# 4. The directory to start in. Outside (this shell and the user's) never
# enters the directories the sandbox writes: the sandbox's repos are given
# with -C, as the first argument, and nothing here cd's into them.
share="$HOME/.local/share/local-sandbox"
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

# 5. Run the launcher with the versions in the approved aqua.yaml.
export SBX_WORKDIR="$workdir"
cd "$root"
case $mode in
claude)
  # ANTHROPIC_BASE_URL and ANTHROPIC_CUSTOM_HEADERS come from the caller.
  exec aqua exec -- node lib/launcher.mjs --mode=claude -- "$@"
  ;;
exec)
  # sbx never forwards the internal API headers.
  unset ANTHROPIC_CUSTOM_HEADERS
  exec aqua exec -- node lib/launcher.mjs --mode=exec -- "$@"
  ;;
*) die "unknown mode: $mode" ;;
esac
