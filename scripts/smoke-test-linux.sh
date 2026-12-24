#!/bin/bash
# The part of smoke-test.sh for Linux only, which sources this file: what is
# done by other means than on macOS.

# What must be hidden stays hidden: files replaced or made while the sandbox
# runs, other names of them, and what is outside the mounts.
mkdir -p "$home/.ssh" "$home/.config/gh" "$home/.config/git" "$home/dot" "$tmp/data" "$tmp/secret"
echo secret >"$home/.ssh/id"
echo secret >"$home/.netrc"
echo secret >"$tmp/secret/s"
echo shown >"$home/.config/git/config"
echo shown >"$tmp/data/f"
ln -s ../.config/git/config "$home/dot/link"
ln -s .config/git/config "$home/.gitconfig"
ln -s "$tmp/data" "$home/repos"
ln -s .ssh "$home/alias"
printf '{"denyRead":["%s"]}\n' "$tmp/secret" >"$config"
# shellcheck disable=SC2016
sbx /bin/bash -c 'echo ready; for _ in $(seq 100); do [ -e "$1/go2" ] && break; sleep 0.1; done
  cat ~/.netrc ~/.npmrc ~/.ssh/id ~/alias/id ~/.config/gh/hosts.yml "$1/secret/s" /proc/*/root/"$HOME"/.netrc
  touch ~/x ~/.config/x "$1/secret/x" /run/user/x /media/x; echo end' - "$tmp" >"$tmp/hidden" 2>&1 &
pid=$!
for _ in $(seq 100); do
  grep -q ready "$tmp/hidden" && break
  sleep 0.1
done
echo secret >"$home/.netrc.new"
mv "$home/.netrc.new" "$home/.netrc"
echo secret >"$home/.npmrc"
echo secret >"$home/.config/gh/hosts.yml"
: >"$tmp/go2"
wait "$pid"
check "linux: hidden files" "ready end" "$(grep -xE 'ready|end|secret' "$tmp/hidden" | tr '\n' ' ' | sed 's/ $//')"
check "linux: nothing is written in hidden places" 5 "$(grep -c 'Read-only file system' "$tmp/hidden")"
# shellcheck disable=SC2088
check "linux: symlinks in the home directory" "shown shown shown" "$(sbx /bin/bash -c 'cat ~/.gitconfig ~/repos/f ~/dot/link' | xargs)"
check "linux: a hidden directory to start in" "1" "$( (cd "$home/.ssh" && status env -i HOME="$home" USER="$USER" PATH=/usr/bin:/bin "$install/bin/sbx" /bin/true </dev/null))"
match "linux: it says why" "is hidden from the sandbox" "$( (cd "$home/.ssh" && env -i HOME="$home" USER="$USER" PATH=/usr/bin:/bin "$install/bin/sbx" /bin/true </dev/null 2>&1) || true)"
rm "$config"

# Each entry takes mounts, whose arguments get longer than one argument of a
# program may be.
(cd "$home" && for i in $(seq 1000); do echo "$i" >"an-entry-with-a-rather-long-name-$i"; done)
check "linux: many entries in the home directory" "1000 1000" "$(sbx /bin/bash -c 'ls ~ | grep -c an-entry; cat ~/an-entry-with-a-rather-long-name-1000' | xargs)"
rm "$home"/an-entry-*

# A read-only mount does not stop writing to a named pipe.
mkfifo "$home/work/fifo"
timeout 3 cat "$home/work/fifo" >"$tmp/fifo.out" &
check "linux: a named pipe outside is not written" 1 "$(status sbx /bin/bash -c 'echo x >fifo')"
wait "$!" || true
check "linux: nothing came through it" "" "$(cat "$tmp/fifo.out")"
rm "$home/work/fifo"

# Other users can read command lines: the password of the proxy is not there.
cat >"$tmp/token" <<'TOKEN'
#!/bin/bash
[[ $HTTP_PROXY =~ ://([^@]+)@ ]] && echo "${BASH_REMATCH[1]##*:}"
# git over SSH, whose proxy command srt gives the password.
cat >"$TMPDIR/ssh" <<'SSH'
#!/bin/bash
sleep 2
SSH
chmod +x "$TMPDIR/ssh"
PATH=$TMPDIR:$PATH git ls-remote git@github.com:octocat/Spoon-Knife.git
TOKEN
chmod +x "$tmp/token"
sbx "$tmp/token" >"$tmp/token.out" 2>/dev/null &
pid=$!
for _ in $(seq 100); do
  [ -s "$tmp/token.out" ] && break
  sleep 0.1
done
for _ in $(seq 50); do
  pgrep -f "^/bin/bash .*/ssh .*github.com" >/dev/null && break
  sleep 0.1
done
check "linux: git over SSH is running" 0 "$(status pgrep -f "/ssh .*github.com")"
match "linux: the password of the proxy" "^.{16}" "$(cat "$tmp/token.out")"
check "linux: it is in no command line" 0 "$(cat /proc/[0-9]*/cmdline 2>/dev/null | grep -acFf "$tmp/token.out")"
wait "$pid" || true

check "linux: /dev/stdout and /dev/stderr that are /dev/null" 0 "$(status sbx /bin/bash -c 'echo x >/dev/stdout && echo x >/dev/stderr')"
check "linux: timeout" "hi" "$(sbx /usr/bin/timeout 5 /bin/echo hi 2>&1)"

# Settings that are not supported.
mkdir -p "$home/notes"
printf '{"extraWrite":[{"dir":"%s","files":["*.md"]}]}\n' "$home/notes" >"$config"
match "linux: extraWrite" "extraWrite is not supported on Linux" "$(sbx /bin/true 2>&1 || true)"
printf '{"setEnv":{"LD_PRELOAD":"x"}}\n' >"$config"
match "linux: LD_PRELOAD" "cannot have LD_PRELOAD" "$(sbx /bin/true 2>&1 || true)"
rm "$config"

# Files given to the command cannot be opened again, and get all the output.
echo input >"$tmp/in"
echo before >"$tmp/out"
# shellcheck disable=SC2016
(cd "$home/work" && env -i HOME="$home" USER="$USER" PATH=/usr/bin:/bin "$install/bin/sbx" /bin/bash -c \
  'cat; echo evil >/proc/self/fd/0; timeout 0.3 cat /proc/self/fd/1 >&2; seq 20000' <"$tmp/in" >>"$tmp/out" 2>"$tmp/err" || true)
check "linux: redirected input" "input" "$(cat "$tmp/in")"
check "linux: redirected output" "before input 20000 20002" "$(head -2 "$tmp/out" | xargs) $(tail -1 "$tmp/out") $(wc -l <"$tmp/out")"
check "linux: the output file is not read" 0 "$(grep -c before "$tmp/err" || true)"
match "linux: a directory as the input" "stdin must not be a directory" "$( (cd "$home/work" && env -i HOME="$home" USER="$USER" PATH=/usr/bin:/bin "$install/bin/sbx" /bin/true <"$tmp" 2>&1) || true)"

# shellcheck disable=SC2016
check "linux: the rest of the input is kept" "a b c" "$(printf '%s\n' a b c >"$tmp/list"; cd "$home/work" && while read -r l; do echo "$l"; env -i HOME="$home" USER="$USER" PATH=/usr/bin:/bin "$install/bin/sbx" /bin/true; done <"$tmp/list" | xargs)"
check "linux: long arguments" "2000 it's" "$(sbx /bin/bash -c 'echo "$# $1"' bash "it's" $(seq -f 'src/components/a-file-with-a-long-name-%g.ts' 1999))"

# Kernel objects of the user: keyrings, shared memory, sockets.
cat >"$tmp/kernel.py" <<'PY'
import ctypes, os, socket, subprocess, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
ADD, KEYCTL = {'x86_64': (248, 250), 'aarch64': (217, 219)}[os.uname().machine]
SESSION, USER = -3, -4
def call(*a):
    return libc.syscall(*[ctypes.c_long(x) if isinstance(x, int) else x for x in a])
def read(key):
    buf = ctypes.create_string_buffer(64)
    n = call(KEYCTL, 11, key, buf, 64)
    return buf.raw[:n].decode() if n >= 0 else None
if sys.argv[1] == 'outside':
    call(KEYCTL, 1, 0)  # a session keyring for this process and its children
    for ring in (SESSION, USER):
        assert call(ADD, b'user', b'smoke-test', b'secret', 6, ring) > 0
    shm = libc.shmget(0x5b5b, 4096, 0o1600)
    dgram = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    dgram.bind(sys.argv[2] + '/dgram')
    dgram.settimeout(0.5)
    r = subprocess.run(sys.argv[3:], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
    try:
        dgram.recv(10)
        print('datagram received')
    except socket.timeout:
        pass
    libc.shmctl(shm, 0, None)
    call(KEYCTL, 21, call(KEYCTL, 10, USER, b'user', b'smoke-test', 0), USER)
    print(r.stdout.decode().strip())
else:
    found = []
    for line in open('/proc/keys'):
        key = int(line.split()[0], 16)
        call(KEYCTL, 8, key, SESSION)
        if read(key) == 'secret':
            found.append('key')
    if libc.shmget(0x5b5b, 4096, 0o600) >= 0:
        found.append('shared memory')
    for kind in (socket.SOCK_DGRAM, socket.SOCK_RAW, socket.SOCK_SEQPACKET):
        try:
            a, b = socket.socketpair(socket.AF_UNIX, kind)
            a.sendto(b'x', sys.argv[2] + '/dgram')
            # SOCK_SEQPACKET ignores the address: the other end gets it.
            b.settimeout(0.5)
            if kind != socket.SOCK_SEQPACKET or b.recv(10) != b'x':
                found.append('socket')
        except OSError:
            pass
    print('found', found)
PY
check "linux: keyrings, shared memory and sockets outside" "found []" "$(run /usr/bin/python3 "$tmp/kernel.py" outside "$tmp" "$install/bin/sbx" /usr/bin/python3 "$tmp/kernel.py" inside "$tmp")"

# Without a terminal, signals to the launcher reach the command, and the network
# still works after it handled one.
# shellcheck disable=SC2016
sbx /bin/bash -c "trap 'echo int; $code https://registry.npmjs.org/zod; exit 6' INT; echo ready; while :; do sleep 0.1; done" >"$tmp/int" 2>&1 &
sbx_pid=$!
for _ in $(seq 100); do
  grep -q ready "$tmp/int" && break
  sleep 0.1
done
launcher=$(pgrep -f "^$install/libexec/local-sandbox launcher .*echo int")
# The whole process group, as a terminal does.
kill -INT "$launcher"
wait "$sbx_pid" && int_code=0 || int_code=$?
check "linux: SIGINT without a terminal" "ready int 200 6" "$(xargs <"$tmp/int") $int_code"

# kill -9 of the launcher ends everything, and the next start removes its files.
# shellcheck disable=SC2016
sbx /bin/bash -c 'setsid sleep 121 & echo ready; sleep 122' >"$tmp/kill" 2>&1 &
for _ in $(seq 100); do
  grep -q ready "$tmp/kill" && break
  sleep 0.1
done
launcher=$(pgrep -f "^$install/libexec/local-sandbox launcher .*sleep 122")
kill -9 "$launcher"
sleep 1
check "linux: nothing is left after kill -9" "" "$(pgrep -af "sleep 12[12]\$|/tmp/local-sandbox-$launcher-" || true)"
sbx /bin/true
check "linux: its files are removed" "" "$(compgen -G "/tmp/local-sandbox-$launcher-*" || true)"

# The same while the sandbox is starting, when not every process is yet set to
# end with its parent.
for i in $(seq 20); do
  sbx /bin/sleep 123 >/dev/null 2>&1 &
  for _ in $(seq 1000); do
    session=$(pgrep -f "^$install/libexec/outer-session .*") && break
    sleep 0.002
  done
  sleep "0.00$((i % 10))"
  pkill -9 -f "^$install/libexec/local-sandbox launcher .*sleep 123"
  wait "$!" 2>/dev/null || true
done
sleep 1
check "linux: nothing is left after kill -9 at the start" "" "$(pgrep -af "sleep 123\$|^$install/libexec/" || true)"
[ -n "$session" ] || echo "note: outer-session was not seen"

# Signing, with a stand-in for gpg.
mkdir -p "$home/bin2"
cat >"$tmp/gpg" <<'GPG'
#!/bin/bash
[ "$*" = "--status-fd=2 -bsau KEY" ] || exit 9
echo "[GNUPG:] SIG_CREATED " >&2
echo "signed $(wc -l)"
GPG
chmod +x "$tmp/gpg"
printf '[user]\n\tsigningkey = KEY\n[gpg]\n\tprogram = %s\n' "$tmp/gpg" >"$home/.config/git/config"
rm "$home/.gitconfig"
check "linux: signing" "signed 2" "$(sbx /bin/bash -c "printf 'tree 0123456789012345678901234567890123456789\nx\n' | gpg-sign --status-fd=2 -bsau KEY 2>/dev/null")"
check "linux: only commits and tags are signed" 1 "$(status sbx /bin/bash -c 'echo x | gpg-sign --status-fd=2 -bsau KEY')"

# The loopback is the sandbox's own.
check "linux: a server in the sandbox" "ok" "$(sbx /bin/bash -c 'mkdir -p "$TMPDIR/w" && cd "$TMPDIR/w" && echo ok >f && { /usr/bin/python3 -m http.server 8123 --bind 127.0.0.1 >/dev/null 2>&1 & } && for _ in $(seq 50); do /usr/bin/curl -sf --noproxy "*" http://127.0.0.1:8123/f && break; sleep 0.1; done')"

rm -rf "$home/.ssh" "$home/.netrc" "$home/.npmrc" "$home/.config/gh" "$home/alias"
