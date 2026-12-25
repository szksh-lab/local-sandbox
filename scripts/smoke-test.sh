#!/bin/bash
# Start real sandboxes from a release archive, with a throwaway HOME and no
# real credential (macOS arm64, Linux x64 and arm64; it needs the network). On
# Linux it needs what README lists under "Linux", and expect and python3.
#
#   scripts/smoke-test.sh [<archive>]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
os=$(uname -s)
case $os-$(uname -m) in
Darwin-*) name=darwin_arm64 ;;
Linux-x86_64) name=linux_amd64 ;;
*) name=linux_arm64 ;;
esac
archive=$(/bin/realpath "${1:-dist/local-sandbox_$name.tar.gz}")
version_want=$(tar -xOzf "$archive" local-sandbox/VERSION)

# Short: the signing socket is under HOME, and its path is limited to 104 bytes.
if [ "$os" = Linux ]; then tmp_parent=/tmp; else tmp_parent=/private/tmp; fi
tmp=$(mktemp -d "${SMOKE_TMPDIR:-$tmp_parent}/sbx.XXXXXX")
tmp=$(cd "$tmp" && pwd -P)
left=
cleanup() {
  [ -z "$left" ] || kill "$left" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

failed=
check() { # <name> <want> <got>
  if [ "$2" = "$3" ]; then
    echo "ok   $1"
  else
    echo "FAIL $1: want [$2], got [$3]"
    failed=1
  fi
}
match() { # <name> <pattern> <got>
  if [[ $3 =~ $2 ]]; then
    echo "ok   $1"
  else
    echo "FAIL $1: want a match of [$2], got [$3]"
    failed=1
  fi
}

home=$tmp/h
mkdir -p "$home/work" "$home/outside" "$tmp/fake" "$home/opt"
tar -xzf "$archive" -C "$home/opt"
install=$home/opt/local-sandbox

# Commands the launcher must not find through PATH outside the sandbox.
# shellcheck disable=SC2016
for c in npm node dirname; do
  printf '#!/bin/bash\n[ -z "${LOCAL_SANDBOX-}" ] || exec /usr/bin/%s "$@"\necho "%s $*" >>%q\n' "$c" "$c" "$tmp/ran" >"$tmp/fake/$c"
  chmod +x "$tmp/fake/$c"
done

# Files and variables the Bun runtime must not read.
echo 'SBX_FROM_DOTENV=1' >"$home/work/.env"
echo 'preload = ["./preload.js"]' >"$home/work/bunfig.toml"
echo "require('fs').appendFileSync('$tmp/ran', 'preload\n')" >"$home/work/preload.js"

run() { # <command> [args...]: in the throwaway environment
  (cd "$home/work" && exec env -i HOME="$home" USER="$USER" LOGNAME="$USER" TERM=dumb \
    PATH="$tmp/fake:/usr/bin:/bin:/usr/sbin:/sbin" AQUA_ROOT_DIR=/nonexistent \
    BUN_OPTIONS="--preload $home/work/preload.js" "$@" </dev/null)
}
sbx() { run "$install/bin/sbx" "$@"; }
status() { "$@" >/dev/null 2>&1 && echo 0 || echo $?; }
code='curl -sS -m 20 -o /dev/null -w %{http_code}'

# The first start on a new machine creates its directories.
check "first start" "hi" "$(sbx /bin/echo hi)"
check "exit code" 7 "$(status sbx /bin/bash -c 'exit 7')"
check "GET to an allowed host" 200 "$(sbx /bin/bash -c "$code https://registry.npmjs.org/zod")"
check "POST to GitHub" 403 "$(sbx /bin/bash -c "$code -X POST -d '{}' https://api.github.com/user/repos")"
match "a host not allowed" "403" "$(sbx /bin/bash -c "$code https://example.com 2>&1 || true")"
check "write outside" 1 "$(status sbx /usr/bin/touch "$home/outside/x")"
check "write to the install directory" 1 "$(status sbx /usr/bin/touch "$install/lib/x")"
# shellcheck disable=SC2016
match "the Java agent" "-javaagent:$install/lib/srt-proxy-agent.jar" "$(sbx /bin/bash -c 'echo "$JAVA_TOOL_OPTIONS"')"
# shellcheck disable=SC2016
check ".env and BUN_* are not passed on" "-" "$(sbx /bin/bash -c 'echo "${SBX_FROM_DOTENV-}-${BUN_OPTIONS-}"')"
check "nothing else ran outside" "" "$(cat "$tmp/ran" 2>/dev/null)"

# A process detached in a running sandbox is found with its version, and is
# ended when sbx exits. The command waits (30 seconds at most) for $tmp/go.
# shellcheck disable=SC2016
sbx /bin/bash -c '(sleep 120 </dev/null >/dev/null 2>&1 &); for _ in $(seq 300); do [ -e "$1" ] && break; sleep 0.1; done' - "$tmp/go" >/dev/null 2>"$tmp/sbx-stderr" &
sbx_pid=$!
ps_out=
for _ in $(seq 100); do
  ps_out=$(run "$install/bin/sbx-ps")
  grep -q 'sleep 120' <<<"$ps_out" && break
  sleep 0.2
done
left=$(awk '/sleep 120$/ { print $1; exit }' <<<"$ps_out")
line=$(grep 'sleep 120' <<<"$ps_out" || true)
if [ "$os" = Linux ]; then found_by=tree; else found_by=marker; fi
case $line in
*"$found_by"*"$version_want (current)"*) echo "ok   sbx-ps" ;;
*) echo "FAIL sbx-ps: [$ps_out]"; failed=1 ;;
esac
: >"$tmp/go"
wait "$sbx_pid" || true
check "no warning about processes left" "" "$(grep 'processes left' "$tmp/sbx-stderr" || true)"
check "the process left is ended when sbx exits" "no sandbox processes" "$(run "$install/bin/sbx-ps" 2>/dev/null)"

config=$home/.config/local-sandbox/config.json
mkdir -p "$(dirname "$config")"

# caCerts: each certificate is in the sandbox's trust bundle once, or the curl
# of macOS fails. The CA is given twice, with a standard root (the second of
# the bundle: the first is srt's own CA).
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -keyout "$tmp/ca.key" -out "$tmp/ca.pem" -days 2 -subj "/CN=sbx smoke test" 2>/dev/null
# shellcheck disable=SC2016
certs='/BEGIN CERTIFICATE/ { s = ""; next } /END CERTIFICATE/ { print s; next } { s = s $0 }'
# shellcheck disable=SC2016
sbx /bin/bash -c 'cat "$CURL_CA_BUNDLE"' >"$tmp/bundle"
awk '/BEGIN CERTIFICATE/ { n++ } n == 2' "$tmp/bundle" >"$tmp/root.pem"
check "caCerts: a standard root to test with" 1 "$(grep -c 'BEGIN CERTIFICATE' "$tmp/root.pem")"
printf '{"caCerts":[{"path":"%s"},{"path":"%s"},{"path":"%s"}]}\n' "$tmp/ca.pem" "$tmp/ca.pem" "$tmp/root.pem" >"$config"
check "caCerts: curl" 200 "$(sbx /bin/bash -c "/usr/bin/$code https://registry.npmjs.org/zod 2>&1")"
# shellcheck disable=SC2016
sbx /bin/bash -c 'cat "$CURL_CA_BUNDLE"' >"$tmp/bundle2"
check "caCerts: no duplicate" "" "$(awk "$certs" "$tmp/bundle2" | sort | uniq -d)"
check "caCerts: the CA is added" 1 "$(awk "$certs" "$tmp/bundle2" | grep -cxF "$(awk "$certs" "$tmp/ca.pem")")"
check "caCerts: nothing else is added" "$(($(grep -c 'BEGIN CERTIFICATE' "$tmp/bundle") + 1))" "$(grep -c 'BEGIN CERTIFICATE' "$tmp/bundle2")"

# The output of srt in the launcher's process (its debug log, with the denyRead
# pattern) has its control characters escaped. macOS only: on Linux the
# launcher refuses such a pattern. The order (before srt) is in bun test.
if [ "$os" = Darwin ]; then
  # JSON's \u001b as it is: not in the format of printf, which newer bash reads.
  printf '%s\n' '{"denyRead":["~/no\u001b[31mred\u009b2J/*/x"]}' >"$config"
  run env SRT_DEBUG=1 "$install/bin/sbx" /bin/echo hi >"$tmp/srt-debug.out" 2>"$tmp/srt-debug" || true
  check "srt output: the command runs" hi "$(cat "$tmp/srt-debug.out")"
  check "srt output: no raw ESC" 0 "$(LC_ALL=C grep -c $'\x1b' "$tmp/srt-debug" || true)"
  check "srt output: no raw C1" 0 "$(LC_ALL=C grep -c $'\xc2\x9b' "$tmp/srt-debug" || true)"
  # Not match: [31m and \x1B are not literal in a regular expression.
  check "srt output: escaped" yes "$(grep -qF 'no\x1B[31mred\u009B2J' "$tmp/srt-debug" && echo yes || echo no)"
  rm "$config"
fi

# sclaude with a fake claude, and a fake token GitHub refuses, which tells that
# the proxy added it. The second message is what GitHub answers (403) after many
# bad tokens from one address, as those shared by the runners of GitHub.
cat >"$tmp/claude" <<EOF
#!/bin/bash
echo "args: \$*"
/usr/bin/curl -sS -m 20 https://api.github.com/zen -H 'Authorization: token sbx-org-example-org'
EOF
chmod +x "$tmp/claude"
cat >"$config" <<EOF
{
  "claudePath": "$tmp/claude",
  "github": { "orgs": ["example-org"], "token": { "command": ["/bin/echo", "fake"], "format": "text" } },
  "inject": [{ "url": "https://registry.npmjs.org", "headers": [{ "name": "X-Smoke-Test", "fixed": "1" }] }]
}
EOF
# srt refuses the connection when api.github.com resolves only to loopback,
# as it sometimes did on the Linux runners of CI. Its debug log has the
# addresses it refused: show them, and try again, only for that refusal.
for attempt in 1 2 3; do
  out=$(run env SRT_DEBUG=1 "$install/bin/sclaude" --foo 2>"$tmp/sclaude-stderr") || true
  grep -v '^\[SandboxDebug\] ' "$tmp/sclaude-stderr" >&2 || true
  [[ $out == *'resolved to a loopback address'* ]] || break
  echo "note sclaude: attempt $attempt: refused: resolved to a loopback address"
  if grep -qF 'Denied address(es) for' "$tmp/sclaude-stderr"; then
    grep -F 'Denied address(es) for' "$tmp/sclaude-stderr" | sed "s/^/note sclaude: attempt $attempt: /"
  else
    echo "note sclaude: attempt $attempt: no \"Denied address(es)\" line in the debug log of srt"
  fi
  if [ "$attempt" -lt 3 ]; then
    echo "note sclaude: retrying in 30s"
    sleep 30
  fi
done
match "sclaude" "^args: --add-dir .* --foo"$'\n'".*(Bad credentials|Maximum number of login attempts exceeded)" "$out"

# Interactive: the sandbox gets a pty of the launcher's, which relays keys,
# Ctrl-C, output and the window size, and leaves the terminal as it was.
rm "$config"
cat >"$tmp/pty.exp" <<'EOF'
set timeout 20
proc want {name pattern} {
  global expect_out spawn_id
  expect {
    -re $pattern { puts "\nRESULT ok   $name" }
    timeout { puts "\nRESULT FAIL $name: timeout"; exit 1 }
    eof { puts "\nRESULT FAIL $name: ended"; exit 1 }
  }
}
# Waits (at most 5 seconds) until the terminal is raw (-icanon), reading the
# output meanwhile: node and Bun set the mode only once the output is read.
proc wait_raw {term} {
  for {set i 0} {$i < 50} {incr i} {
    expect -timeout 0 -re {.+} {}
    if {[regexp {(^|\s)-icanon(\s|$)} [exec /bin/stty -a < $term]]} return
    after 100
  }
}
log_user 0
# The terminal's output, hidden above, for a failure: -a logs it all the same.
log_file -noappend -a $env(PTY_LOG)
spawn -noecho /bin/bash --norc --noprofile
set term $spawn_out(slave,name)
stty rows 33 columns 101 < $term
send "PS1='outer> '; before=\$(stty -g)\r"
expect "outer> "
send "$env(SBX) /bin/bash --norc --noprofile -c 'echo tty=\$(tty); echo size=\$(stty size); read x; echo got:\$x; read -rsn1 k; echo key:\$k; trap \"echo winch=\\\$(stty size)\" WINCH; trap \"echo int; exit 7\" INT; echo ready; while :; do sleep 0.2; done'\r"
want "pty: starts" {tty=(/dev/(ttys[0-9]+|pts/[0-9]+|console))[\r\n]}
# On Linux the sandbox has terminals of its own, with names of their own.
if {$expect_out(1,string) eq $term && $tcl_platform(os) ne "Linux"} { puts "\nRESULT FAIL pty: the user's terminal is in the sandbox"; exit 1 }
want "pty: window size" {size=33 101[\r\n]}
send "hello\r"
want "pty: keys and output" {got:hello[\r\n]}
send "k"
want "pty: a key without Enter (raw mode)" {key:k[\r\n]}
want "pty: ready" {ready[\r\n]}
stty rows 20 columns 50 < $term
want "pty: resize" {winch=20 50[\r\n]}
send "\003"
want "pty: Ctrl-C" {int[\r\n]}
expect "outer> "
send "echo code=\$? same=\$(\[ \"\$(stty -g)\" = \"\$before\" \] && echo yes || echo no)\r"
want "pty: exit code and terminal settings" {code=7 same=yes[\r\n]}
send "$env(SBX) /bin/bash --norc --noprofile -c 'echo started; read x; echo got:\$x; exit 5'\r"
want "pty: Ctrl-Z starts" {started[\r\n]}
send "\032"
# Not "Stopped (tty output)" or "(tty input)": stopped by Ctrl-Z itself.
want "pty: Ctrl-Z stops the job" {Stopped +[^ (\r\n][^\r\n]*[\r\n]+outer> }
send "fg\r"
send "after\r"
want "pty: fg resumes it with the keys" {got:after[\r\n]}
expect "outer> "
send "echo code=\$? same=\$(\[ \"\$(stty -g)\" = \"\$before\" \] && echo yes || echo no)\r"
want "pty: exit code and terminal settings after Ctrl-Z" {code=5 same=yes[\r\n]}
# The size changed while stopped (no SIGWINCH reaches the launcher then) is
# passed on after fg: after Ctrl-Z, and after a stop from outside. Here and
# below, -\$((1+1)) keeps the echo of the typed line (which may wrap) from
# matching the pattern.
send "$env(SBX) /bin/bash --norc --noprofile -c 'trap \"echo winch=\\\$(stty size)\" WINCH; echo resize-stop-\$((1+1)); while :; do sleep 0.2; done'\r"
want "pty: resize while stopped starts" {resize-stop-2[\r\n]}
send "\032"
want "pty: resize while stopped: Ctrl-Z stops the job" {Stopped +[^ (\r\n][^\r\n]*[\r\n]+outer> }
stty rows 25 columns 60 < $term
send "fg\r"
want "pty: fg passes on the size changed after Ctrl-Z" {winch=25 60[\r\n]}
exec /usr/bin/pkill -TSTP -f {libexec/local-sandbox launcher .*resize-stop}
want "pty: resize while stopped: TSTP from outside stops the job" {Stopped[^\r\n]*[\r\n]+outer> }
stty rows 26 columns 61 < $term
send "fg\r"
want "pty: fg passes on the size changed after a stop from outside" {winch=26 61[\r\n]}
send "\003"
expect "outer> "
# Without pty mode (stdin is not a terminal), the output pty gets the size
# changed while stopped after fg. It is not the command's controlling
# terminal (no SIGWINCH): its size is read.
send "$env(SBX) /bin/bash --norc --noprofile -c 'exec 3>&1; echo out-pty-\$((1+1)); while :; do echo size=\$(stty size <&3); sleep 0.3; done' </dev/null\r"
want "output pty: resize while stopped starts" {out-pty-2[\r\n]}
send "\032"
want "output pty: Ctrl-Z stops the job" {Stopped[^\r\n]*[\r\n]+outer> }
stty rows 27 columns 62 < $term
send "fg\r"
want "output pty: fg passes on the size changed while stopped" {size=27 62[\r\n]}
send "\003"
expect "outer> "
# Back to the first size: in a narrower terminal, a typed line wraps, and
# its echo could match a pattern that ends with a line break.
stty rows 33 columns 101 < $term
# A signal to the launcher reaches the command, which handles it and ends
# with its own code (pty-session in between is not ended by it).
send "$env(SBX) /bin/bash --norc --noprofile -c 'trap \"echo got-term; sleep 1; exit 9\" TERM; echo term-ready; while :; do sleep 0.2; done'\r"
want "pty: TERM starts" {term-ready[\r\n]}
exec /usr/bin/pkill -TERM -f {libexec/local-sandbox launcher .*term-ready}
want "pty: TERM reaches the command" {got-term[\r\n]}
expect "outer> "
send "echo code=\$?\r"
want "pty: the command's exit code after TERM" {code=9[\r\n]}
# The command that handles a signal to the launcher keeps the network: srt,
# whose handlers would run before the launcher's, does not stop its proxy then.
send "$env(SBX) /bin/bash --norc --noprofile -c 'trap \"echo got-term; echo net=\\\$(/usr/bin/curl -sS -m 20 -o /dev/null -w %{http_code} https://registry.npmjs.org/zod 2>&1); exit 8\" TERM; echo netcheck-term-\$((1+1)); while :; do sleep 0.2; done'\r"
want "pty: network after TERM starts" {netcheck-term-2[\r\n]}
exec /usr/bin/pkill -TERM -f {libexec/local-sandbox launcher .*netcheck-term}
want "pty: network after TERM" {net=200[\r\n]}
expect "outer> "
send "$env(SBX) /bin/bash --norc --noprofile -c 'trap \"echo got-int; echo net=\\\$(/usr/bin/curl -sS -m 20 -o /dev/null -w %{http_code} https://registry.npmjs.org/zod 2>&1); exit 8\" INT; echo netcheck-int-\$((1+1)); while :; do sleep 0.2; done'\r"
want "pty: network after INT starts" {netcheck-int-2[\r\n]}
exec /usr/bin/pkill -INT -f {libexec/local-sandbox launcher .*netcheck-int}
want "pty: network after INT" {net=200[\r\n]}
expect "outer> "
# In the background the launcher must neither stop (SIGTTOU) nor put its
# terminal settings over the outer shell's when it exits.
send "$env(SBX) /bin/bash --norc --noprofile -c 'echo started; sleep 2; exit 6'\r"
want "pty: bg starts" {started[\r\n]}
send "\032"
expect "outer> "
send "bg; stty -echo; sleep 6; stty -a | grep -o -- '-echo ' | head -1; stty echo\r"
want "pty: bg ends with its code, the outer settings kept" {Exit 6[^\r\n]*[\r\n]+(.*[\r\n]+)?-echo }
expect "outer> "
send "$env(SBX) /bin/bash --norc --noprofile -c 'echo started; sleep 30'\r"
want "pty: kill starts" {started[\r\n]}
send "\032"
expect "outer> "
# jobs-\$((1+1)): the echo of the typed line does not match jobs-2.
send "kill %1; sleep 3; jobs; echo jobs-\$((1+1))\r"
# The job's end, then nothing more from jobs (no launcher left stopped).
want "pty: kill %1 of a stopped job ends it, and no job is left" {(Terminated|Exit 143)[^\r\n]*[\r\n]+jobs-2[\r\n]}
# The launcher itself stopped from outside: after fg the terminal is raw
# again, so a key without Enter reaches the command. On SIGTSTP the launcher
# sets the terminal back before it stops (bash would put its own settings
# back anyway: the log below tells that the launcher did), twice in a row
# (the listener is set again), and Ctrl-Z of the command between still goes
# its own way. Not "Stopped (signal)": stopped by SIGTSTP itself, not by
# SIGSTOP. SIGSTOP cannot be caught. The pattern must match the launcher
# only (a stop of the command goes the Ctrl-Z way).
send "$env(SBX) /bin/bash --norc --noprofile -c 'echo stop-out; while read -rsn1 k; do echo key:\$k; \[ \"\$k\" = q \] && exit 4; done'\r"
want "pty: stop from outside starts" {stop-out[\r\n]}
puts "\nLAUNCHER [exec /usr/bin/pgrep -f {libexec/local-sandbox launcher .*stop-out}]"
exec /usr/bin/pkill -TSTP -f {libexec/local-sandbox launcher .*stop-out}
want "pty: TSTP from outside stops the job" {Stopped +[^ (\r\n][^\r\n]*[\r\n]+outer> }
send "fg\r"
wait_raw $term
send "a"
want "pty: a key without Enter after fg (raw mode again)" {key:a[\r\n]}
exec /usr/bin/pkill -TSTP -f {libexec/local-sandbox launcher .*stop-out}
want "pty: TSTP from outside stops the job again" {Stopped +[^ (\r\n][^\r\n]*[\r\n]+outer> }
send "fg\r"
wait_raw $term
send "b"
want "pty: a key without Enter after the second fg" {key:b[\r\n]}
send "\032"
want "pty: Ctrl-Z after a stop from outside stops the job" {Stopped +[^ (\r\n][^\r\n]*[\r\n]+outer> }
send "fg\r"
wait_raw $term
send "c"
want "pty: a key without Enter after Ctrl-Z and fg" {key:c[\r\n]}
exec /usr/bin/pkill -STOP -f {libexec/local-sandbox launcher .*stop-out}
want "pty: STOP from outside stops the job" {Stopped[^\r\n]*[\r\n]+outer> }
# Wait before bg: sent at once, bg lets the launcher read the terminal before
# its SIGCONT handler stops the input, and SIGTTIN stops it ("Stopped (tty
# input)"). fg then sets raw again after that stop, and the way tested here
# (the input stopped in the background, raw again on fg) is not taken.
after 1000
send "bg\r"
expect "outer> "
# The sleep: a stop by SIGTTIN right after bg shows up in jobs.
send "sleep 1; jobs -l; echo jobs-\$((1+1))\r"
want "pty: the job runs in the background after bg" {Running[^\r\n]*[\r\n]+jobs-2[\r\n]}
expect "outer> "
send "fg\r"
wait_raw $term
send "d"
want "pty: a key without Enter after bg and fg (raw mode again)" {key:d[\r\n]}
send "q"
expect "outer> "
send "echo code=\$? same=\$(\[ \"\$(stty -g)\" = \"\$before\" \] && echo yes || echo no)\r"
want "pty: exit code and terminal settings after a stop from outside" {code=4 same=yes[\r\n]}
send "exit\r"
expect eof
EOF
launcher_log=$home/.local/state/local-sandbox/log/launcher.log
launcher_lines_before=0
if [ -f "$launcher_log" ]; then launcher_lines_before=$(($(wc -l <"$launcher_log"))); fi
# Whether a check of pty failed, apart from the checks before.
failed_before=$failed
failed=
pty_out=$(run /usr/bin/env SBX="$install/bin/sbx" PTY_LOG="$tmp/pty.log" /usr/bin/expect -f "$tmp/pty.exp" 2>&1 || true)
grep '^RESULT' <<<"$pty_out" | sed 's/^RESULT //' || true
# Every check of pty.exp must pass: one RESULT ok per want.
if [ "$(grep -c '^RESULT ok' <<<"$pty_out")" != "$(grep -c '^want ' "$tmp/pty.exp")" ]; then
  echo "FAIL interactive: [$pty_out]"
  failed=1
fi
# The launcher of the stop from outside set the terminal back on each SIGTSTP
# (two), and not on Ctrl-Z of the command (it stops itself without it).
launcher_pid=$(sed -n 's/^LAUNCHER \([0-9]*\).*/\1/p' <<<"$pty_out")
check "pty: the launcher handled each SIGTSTP from outside" 2 \
  "$(grep -c "\[${launcher_pid:-none}\] pty-job: SIGTSTP from outside" "$launcher_log" || true)"
pty_failed=$failed
failed=${failed_before:-$failed}

show_tail() { # <title> <max lines> <file>: the end of a file, with CR removed and other controls made visible
  if [ ! -s "$3" ]; then
    printf -- '--- pty: %s ---\n(none)\n' "$1"
    return
  fi
  # awk 1 ends the last line (a prompt has no newline), after cat -v: BSD awk
  # stops a line at NUL.
  tr -d '\r' <"$3" | cat -v | awk 1 >"$tmp/show"
  local n
  n=$(($(wc -l <"$tmp/show")))
  if [ "$n" -le "$2" ]; then
    printf -- '--- pty: %s (%d lines) ---\n' "$1" "$n"
  else
    printf -- '--- pty: %s (the last %d of %d lines) ---\n' "$1" "$2" "$n"
  fi
  tail -n "$2" "$tmp/show"
}
# On a failure of pty, what the terminal showed and what the launchers logged
# meanwhile, before the later checks write more to launcher.log.
if [ -n "$pty_failed" ]; then
  : >"$tmp/launcher-pty.log"
  if [ -f "$launcher_log" ]; then
    tail -n "+$((launcher_lines_before + 1))" "$launcher_log" >"$tmp/launcher-pty.log" || true
  fi
  show_tail "the terminal output" 100 "$tmp/pty.log" || true
  show_tail "launcher.log written during the pty checks" 50 "$tmp/launcher-pty.log" || true
  echo "--- pty: end ---"
fi

if [ "$os" = Linux ]; then
  # shellcheck source=scripts/smoke-test-linux.sh
  source scripts/smoke-test-linux.sh
fi

# Refuses places the sandbox can write, in both directions.
for dir in "$home/opt" "$install/lib"; do
  printf '{"extraWrite":[{"dir":"%s","files":["*.md"]}]}\n' "$dir" >"$config"
  match "extraWrite ${dir#"$home/"}" "is installed in .*overlaps" "$(sbx /usr/bin/true 2>&1 || true)"
done
rm "$config"
bad=$home/.local/share/local-sandbox/cache
tar -xzf "$archive" -C "$bad"
match "installed in the sandbox's place" "which the sandbox can write" "$(run "$bad/local-sandbox/bin/sbx" /usr/bin/true 2>&1 || true)"
match "sbx-ps in the sandbox's place" "which the sandbox can write" "$(run "$bad/local-sandbox/bin/sbx-ps" 2>&1 || true)"

# Refuses an incomplete install directory.
mv "$install/lib/srt-proxy-agent.jar" "$tmp/jar"
match "missing file" "is missing" "$(sbx /usr/bin/true 2>&1 || true)"

[ -z "$failed" ] || exit 1
echo "all passed"
