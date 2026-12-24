#!/bin/bash
# Start real sandboxes from a release archive, with a throwaway HOME and no
# real credential (macOS arm64; it needs the network).
#
#   scripts/smoke-test.sh [<archive>]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
archive=$(/bin/realpath "${1:-dist/local-sandbox_darwin_arm64.tar.gz}")
version_want=$(tar -xOzf "$archive" local-sandbox/VERSION)

# Short: the signing socket is under HOME, and its path is limited to 104 bytes.
tmp=$(mktemp -d "${SMOKE_TMPDIR:-/private/tmp}/sbx.XXXXXX")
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

# A process left after sbx exits is found with its version.
sbx /bin/bash -c '(sleep 120 </dev/null >/dev/null 2>&1 &)'
ps_out=$(run "$install/bin/sbx-ps")
left=$(awk '/sleep 120/ { print $1; exit }' <<<"$ps_out")
line=$(grep 'sleep 120' <<<"$ps_out" || true)
case $line in
*marker*"$version_want (current)"*) echo "ok   sbx-ps" ;;
*) echo "FAIL sbx-ps: [$ps_out]"; failed=1 ;;
esac

config=$home/.config/local-sandbox/config.json
mkdir -p "$(dirname "$config")"

# sclaude with a fake claude, and a fake token GitHub refuses (401, not the
# 200 of a request without a token: the proxy added it).
cat >"$tmp/claude" <<EOF
#!/bin/bash
echo "args: \$*"
$code https://api.github.com/zen -H 'Authorization: token sbx-org-example-org'
EOF
chmod +x "$tmp/claude"
cat >"$config" <<EOF
{
  "claudePath": "$tmp/claude",
  "github": { "orgs": ["example-org"], "token": { "command": ["/bin/echo", "fake"], "format": "text" } },
  "inject": [{ "url": "https://registry.npmjs.org", "headers": [{ "name": "X-Smoke-Test", "fixed": "1" }] }]
}
EOF
match "sclaude" "^args: --add-dir .* --foo"$'\n'"401$" "$(run "$install/bin/sclaude" --foo)"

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
