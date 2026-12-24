#!/bin/bash
# Shared start-up of sclaude and sbx (outside the sandbox).
# Usage: start.sh <claude|exec> [-C <dir>] [args...]
set -euo pipefail

# Byte $2 of $1 as a number (0-255), in $byte. The caller sets LC_ALL=C.
byte_at() {
  printf -v byte '%d' "'${1:$2:1}"
  [ "$byte" -ge 0 ] || byte=$((byte + 256))
}

# For the messages below, which may have names made in the sandbox (the
# directory of -C resolved through a symlink there): $1 with the controls
# escaped as the launcher does (lib/term-filter.mjs), in $escaped. C0, LF and
# DEL as \xNN, C1 as \uNNNN, and the bytes that are not valid UTF-8 as \xNN
# (the launcher writes them as U+FFFD), so that a name cannot send control
# sequences to the terminal or start a line of its own. The rest, '\' and
# valid UTF-8 included, is kept as it is. Byte by byte whatever the locale,
# with no commands, in bash 3.2 (macOS's /bin/bash) too.
escape_message() {
  local LC_ALL=C
  local s=$1 out='' i=0 n need lo hi j byte lead
  n=${#s}
  while [ "$i" -lt "$n" ]; do
    byte_at "$s" "$i"
    lead=$byte
    if [ "$lead" -lt 32 ] || [ "$lead" -eq 127 ]; then
      printf -v byte '\\x%02X' "$lead"
      out+=$byte
      i=$((i + 1))
      continue
    fi
    if [ "$lead" -lt 128 ]; then
      out+=${s:i:1}
      i=$((i + 1))
      continue
    fi
    # The length of the character from its first byte, and the range of its
    # second byte (RFC 3629: no overlong forms, surrogates or code points
    # above U+10FFFF).
    lo=128 hi=191
    if [ "$lead" -ge 194 ] && [ "$lead" -le 223 ]; then
      need=1
    elif [ "$lead" -ge 224 ] && [ "$lead" -le 239 ]; then
      need=2
      [ "$lead" -ne 224 ] || lo=160
      [ "$lead" -ne 237 ] || hi=159
    elif [ "$lead" -ge 240 ] && [ "$lead" -le 244 ]; then
      need=3
      [ "$lead" -ne 240 ] || lo=144
      [ "$lead" -ne 244 ] || hi=143
    else
      need=0
    fi
    j=1
    while [ "$need" -gt 0 ] && [ "$j" -le "$need" ]; do
      if [ $((i + j)) -ge "$n" ]; then
        need=0
        break
      fi
      byte_at "$s" $((i + j))
      if [ "$byte" -lt "$lo" ] || [ "$byte" -gt "$hi" ]; then
        need=0
        break
      fi
      lo=128 hi=191
      j=$((j + 1))
    done
    if [ "$need" -eq 0 ]; then
      printf -v byte '\\x%02X' "$lead"
      out+=$byte
      i=$((i + 1))
      continue
    fi
    byte_at "$s" $((i + 1))
    if [ "$lead" -eq 194 ] && [ "$byte" -le 159 ]; then
      printf -v byte '\\u%04X' "$byte"
      out+=$byte
    else
      out+=${s:i:need+1}
    fi
    i=$((i + need + 1))
  done
  escaped=$out
}

die() {
  escape_message "$*"
  printf 'sandbox: %s\n' "$escaped" >&2
  exit 1
}

mode=$1
shift

os=$(/usr/bin/uname -s)
if [ "$os" = Linux ] && [ "$(/usr/bin/id -u)" = 0 ]; then
  die "do not run it as root"
fi

state="$HOME/.local/state/local-sandbox"
share="$HOME/.local/share/local-sandbox"
self=$(/bin/realpath "${BASH_SOURCE[0]}") || die "cannot resolve the script path"
root=$(/usr/bin/dirname "$(/usr/bin/dirname "$self")")

# 1. The launcher runs outside the sandbox, so it must not be in a place the
# sandbox can write. The launcher checks this again with extraWrite, in both
# directions (lib/config.mjs).
share_real=$(/bin/realpath "$share" 2>/dev/null) || share_real=$share
case $root in
"$share" | "$share"/* | "$share_real" | "$share_real"/* | /tmp/claude | /tmp/claude/* | /private/tmp/claude | /private/tmp/claude/*)
  die "local-sandbox is installed in $root, which the sandbox can write. Install it elsewhere (see README)" ;;
esac

# 2. Its files must be its own, not links out of it. Without the jar, srt
# would look for npm outside the sandbox.
if [ "$os" = Linux ]; then
  files=(libexec/apply-seccomp libexec/inner-session libexec/outer-session libexec/socat-session)
else
  files=(lib/reaper.pl libexec/pty-session)
fi
for f in VERSION config.json lib lib/gh lib/gpg-sign lib/inner.sh lib/pty.node lib/srt-proxy-agent.jar libexec libexec/local-sandbox "${files[@]}"; do
  [ -e "$root/$f" ] || die "$root/$f is missing. Install the whole archive (see README)"
  [ "$(/bin/realpath "$root/$f")" = "$root/$f" ] || die "$root/$f points outside the install directory"
done
while IFS= read -r -d '' link; do
  target=$(/bin/realpath "$link" 2>/dev/null) || die "broken symlink in the install directory: $link"
  case $target in
  "$root"/*) ;;
  *) die "symlink out of the install directory: $link" ;;
  esac
done < <(/usr/bin/find "$root" -type l -print0)

# 3. The executable has the Bun runtime, which reads BUN_* (BUN_OPTIONS can
# load other code, BUN_CONFIG_VERBOSE_FETCH prints headers).
unset ${!BUN_@}
launcher="$root/libexec/local-sandbox"

# The CA certificates of caCerts, for the proxy's upstream TLS and the sandbox.
# This also checks the config.
ca="$state/corp-ca.pem"
(cd "$root" && "$launcher" collect-ca "$ca") || exit 1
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
  workdir=$(/bin/realpath "$2" 2>/dev/null) || die "cannot resolve $2"
  case $workdir in
  "$repos"/*) ;;
  *) die "-C takes a directory under $repos (the sandbox's repos), not $workdir. Elsewhere, cd there and start without -C" ;;
  esac
  [ -d "$workdir" ] || die "$workdir is not a directory"
  shift 2
else
  workdir=$(/bin/realpath "$PWD" 2>/dev/null) || die "cannot resolve the current directory"
  case $workdir in
  "$share" | "$share"/*)
    die "do not cd into $share outside the sandbox (the sandbox writes there). Start with -C <dir> for the sandbox's repos" ;;
  esac
fi

# The descriptors this script got from its caller beyond stdio are not passed
# on: one open on the user's terminal would reach the sandbox (the
# launcher does not close every one when it starts a process). 255 is the one bash reads this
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
# Started with SIGHUP ignored (nohup sbx ...): tell the launcher, which
# cannot see it (a handler of its own would undo it). bash keeps an ignored
# SIGHUP and perl inherits it. Without an environment: PERL5OPT and the like.
if /usr/bin/env -i /usr/bin/perl -e 'exit((($SIG{HUP} // "") eq "IGNORE") ? 0 : 1)' </dev/null >/dev/null 2>&1; then
  export SBX_NOHUP=1
else
  unset SBX_NOHUP
fi
cd "$root"
case $mode in
claude)
  exec "$launcher" launcher --mode=claude -- "$@"
  ;;
exec)
  exec "$launcher" launcher --mode=exec -- "$@"
  ;;
*) die "unknown mode: $mode" ;;
esac
