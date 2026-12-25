# local-sandbox

A wrapper that runs Claude Code (`sclaude`) and any command (`sbx`) inside [srt](https://github.com/anthropic-experimental/sandbox-runtime) (Anthropic's sandbox runtime).

## Why not srt alone

srt provides the means of confinement: the Seatbelt profile, the network proxy, TLS termination, rules on requests, `filterRequest`, and `credentials`. It does not decide what to confine and what to allow, or whether day-to-day development still works inside. local-sandbox uses srt as a library and builds one configuration for running Claude Code and development commands without giving them any credential.

What local-sandbox adds, and why srt's settings alone are not enough:

| | What local-sandbox does | Why srt alone is not enough |
|---|---|---|
| Credentials | The proxy outside the sandbox adds the GitHub token and API credentials to requests. Nothing real is passed into the sandbox | srt's `credentials` masking puts a sentinel in the sandbox and replaces it on egress, including in request bodies, so an API that echoes the body gives the real value back. Obtaining the token (from a CLI, the keychain) is outside srt too |
| GitHub writes | Pushes only to configured organizations; refuses pushes to `main` / `master`, merges through REST, and direct ref and content updates | srt's request rules match hosts and paths; they do not read which refs a git push updates |
| Claude Code | A separate `CLAUDE_CONFIG_DIR` with only what is needed copied from `~/.claude`; credentials removed from `mcpServers`; the launcher authenticates HTTP MCP servers with OAuth outside and the proxy adds their tokens (`mcpOAuth`) | `~/.claude` holds session records and plugin tokens that must not be readable, but Claude Code does not work without some of it |
| git | Commit signing is delegated to the launcher, so the key never enters the sandbox. The sandbox works in its own repos, which git outside never touches | Keys and the safety of git outside are out of srt's scope |
| Terminal | The sandbox never gets your terminal: started interactively, it gets a pty of the launcher's; otherwise output ptys of the launcher's for stdout and stderr, and no terminal input. It loses them when the command ends. Rules appended to srt's profile deny other terminals and TIOCSTI | srt's `allowPty` does not distinguish terminals, and the sandbox uses your terminal itself |
| Hardening outside | The bash and git run outside get a fixed PATH and environment | Part of srt's wrapped command runs in a shell outside the sandbox |

### What it protects

Against code in the sandbox (the agent, install scripts of dependencies, builds and tests):

1. Reading credentials: the GitHub token, API credentials, the claude.ai token, the tokens of the MCP servers in `mcpOAuth`, the signing key, and credential files
2. Sending data to destinations not allowed
3. Writing outside the sandbox (the outside repos, the records in `~/.claude`, shell settings and so on), except the files you allow with `extraWrite`
4. On GitHub, pushing to `main` / `master`, merging through REST, and updating refs and contents directly (GraphQL is left to branch protection)

### What it does not protect

- Sandboxes from each other: all sandboxes are one trust domain
- Operations on GitHub within the permissions of the token the proxy adds
- Code the sandbox pushed, or the contents of the sandbox's repos, when run outside
- Claude Code outside following the rules in "Settings of Claude Code outside"
- Pushes to protected branches other than `main` / `master` (use branch protection)

See "Remaining risks" for details.

### What it leaves to you

- Obtaining credentials: logging in to the tools that issue tokens (`ghtkn auth` and so on). local-sandbox only runs them outside the sandbox and adds the values in the proxy. Where those tools store tokens must be in `denyRead`
- Fitting your organization: internal API headers, a corporate CA, and the destinations to allow are configuration
- Installing tools: claude, gh, git and so on
- Installing and updating local-sandbox itself in a place the sandbox cannot write, and deciding which version to trust (see "Install and update")
- Work outside the sandbox: cloning into the outside repos, merging, docker and so on
- Windows, Intel Macs, and Linux distributions other than Ubuntu
- Signing other than gpg (`gpg.format=ssh` and so on)

## Overview

This describes macOS. What is different on Linux is in "Linux".

- The launcher's proxy, running outside the sandbox, adds GitHub tokens and the credentials of the APIs you configure (`inject`) to requests. The values come from commands you configure, run outside the sandbox. No real credential is passed into the sandbox; where a client refuses to start without one, a non-secret placeholder is passed (`placeholderEnv`) and the proxy replaces it
- Credential files of gh, AWS and others (`denyRead`), the records in `~/.claude`, and the keychain files cannot be read from inside the sandbox
- Started interactively (stdin and stdout are terminals, and `sclaude` / `sbx` is the foreground job), the sandbox never gets your terminal (pty mode). The launcher, outside the sandbox, makes a new pty and gives it to the command as stdin and stdout (and stderr if it is a terminal), and relays keys, output and the window size between your terminal and the pty. The pty has the settings of your terminal. When the command ends, the launcher kills the processes left in its process group and closes the pty: a process left in the sandbox (see below) can no longer read or write any terminal
  - The sandbox uses the pty through the descriptors it inherits and through `/dev/tty` (its controlling terminal). It cannot open the pty by its path (`/dev/ttysNNN`), which a new terminal gets soon after the pty is closed. Writing to `/dev/stdout`, `/dev/stderr` and `/dev/fd/N` fails in the sandbox with or without pty mode (srt's profile)
  - Ctrl-Z stops the command and `sclaude` / `sbx` with it, back to the outer shell, as outside the sandbox. `fg` resumes it (the size of the terminal is passed on if it changed meanwhile); after `bg` the command goes on without input, until `fg` (the input comes back within half a second). Keys typed after Ctrl-Z, until the outer shell comes back (see the check below), are dropped; keys typed after that go to the outer shell. SIGINT and SIGQUIT sent to `sclaude` / `sbx` while it prepares to stop (until the outer shell comes back) are ignored, and so are Ctrl-C and Ctrl-\ typed then where there is no check (see below): the command stays stopped. A parent of `sclaude` / `sbx` in its process group (a script running it, make) still gets them. If the command is continued from another terminal while `sclaude` / `sbx` prepares to stop, it does not stop: macOS does not always tell it that the command continued, so right before stopping, the launcher checks with `/bin/ps` whether the command is still stopped. Then the launcher continues the whole group of the command, as `fg` would, whether the `kill -CONT` went to the command alone (`kill -CONT <pid>`) or to its process group (`kill -CONT -<pid>`). If it is continued during the check below, keys typed until your terminal answers the check's query (at most a second after the query) are still dropped, so that the answer does not reach the command as keys. If `sclaude` / `sbx` is stopped from outside meanwhile and put in the background (`bg`), the outer shell reads the answer, and the launcher no longer waits for it (see the check below). A `kill -CONT` to another process of the group only, or after `sclaude` / `sbx` has stopped, does not bring it back: use `fg`. While stopped, the output of the processes of the sandbox that were not stopped (the command's background jobs, for one) is held once the output written before the stop has been shown (from the start of the check), and shown after `fg` (after `bg` it is shown again, as the command's output is). While stopped, the launcher's proxy and signing stop too, for every process of the sandbox. A job stopped inside an interactive shell in the sandbox (`sbx zsh`) goes back to that shell, as usual. Only a stop of the command itself counts: a program it runs that stops only itself leaves it running
  - Before your terminal goes back to the outer shell (when the command ends, and when it stops), the launcher checks that your terminal has answered everything the sandbox (and the launcher's own warnings, which may show names made in the sandbox) wrote to it: it writes CAN and a status query (`ESC[5n`) and reads and drops your terminal's input until the answers (`ESC[0n`) have caught up with the status queries written, those of the output counted on the generous side. The terminal answers in order, so the answers to the queries of the command (cursor position `ESC[6n`, window title `ESC[21t` and so on) come before and are dropped too, and the outer shell never reads them. Keys typed meanwhile are dropped and not echoed (Ctrl-C too): when the command ends, from the end of its output until the launcher exits (the cleanup, usually about 0.1 seconds, and the terminal's answer); when it stops, while its output is shown (up to 0.2 seconds) and until the terminal answers. If the terminal does not answer within a second, the launcher gives up and prints `sandbox: warning: the terminal did not answer within 1s; ...`. Once the outer shell reads your terminal (after Ctrl-Z, `kill -TSTP` of `sclaude` / `sbx`, or `bg`), the answers not read yet are its: the launcher gives them up, and does not count the status queries written while it is in the background (after `bg`), so that the check of a later Ctrl-Z after `fg` does not wait for them. Answers the outer shell did not read (nothing read your terminal meanwhile) reach the command after `fg`, which asked for them. Each check is logged (`late replies (exit|stop): ...`). There is no check when stdin and stdout are different terminals, when the launcher is not in the foreground, and when the terminal is gone
  - For this the helper `libexec/pty-session` of the archive leads the pty's session and runs the command in a process group of its own: a group that led the session would be orphaned, and the kernel ignores Ctrl-Z there. Where `sclaude` / `sbx` cannot stop (its own process group is orphaned: `exec sclaude`, a tmux window's command, `ssh -t host sclaude`), Ctrl-Z does nothing, and neither does a Ctrl-C typed in the moment after it. A command stopped by SIGSTOP stays stopped there until it gets SIGCONT, as outside the sandbox: `kill -STOP` from another terminal, bash's `suspend`, and a program that handles Ctrl-Z by stopping itself with SIGSTOP (some Rust TUIs). Send `kill -CONT <pid>` from another terminal, or close the window, which ends the command
  - If `sclaude` / `sbx` itself is stopped from outside (`kill -TSTP <pid>` or `kill -STOP <pid>` from another terminal), the outer shell gets the terminal back as for any stopped job, while the command goes on running (its output is shown once `sclaude` / `sbx` continues). On SIGTSTP it sets your terminal back from raw mode before it stops, as on Ctrl-Z, so that commands you start from the outer shell meanwhile get a terminal where Ctrl-C works (fish passes on what a stopped job left; zsh, bash and ksh set their own mode anyway). It does not while it waits for the terminal's late answers (about a second, while stopping on Ctrl-Z and at the end) or after the command ended. SIGSTOP cannot be caught: the terminal is left raw, and in fish Ctrl-C does nothing in the commands you start until `fg` (or `stty isig`). `fg` makes your terminal raw again, whatever the outer shell set (zsh and bash leave it in their own mode), so keys reach the command one by one as before; after `bg` and `fg` this happens within half a second. After `kill -STOP`, a `bg` that comes right after the outer shell reports the stop (as when a script sends it) may stop `sclaude` / `sbx` again with `Stopped (tty input)` (bash) or `suspended (tty input)` (zsh), because it read your terminal from the background before it could stop reading it (on SIGTSTP it stops reading first): another `bg` only stops it again the same way, but `fg` brings it back as above (raw, keys reaching the command one by one), and the command goes on running meanwhile. While it is stopped, the proxy and signing stop as after Ctrl-Z
  - The pty comes from node-pty's native module (`lib/pty.node`; `open` and `resize` only), which the launcher loads outside the sandbox
- Otherwise (`sbx git log | less`, `sbx git diff > x.patch`, `sbx make &`, `echo x | sbx git log`), the sandbox never gets your terminal either. Descriptors that are not terminals (pipes, files) are given as they are
  - stdin that is a terminal is replaced with `/dev/null`: the command reads nothing (EOF)
  - stdout and stderr that are terminals get an output pty the launcher makes (one for both when they are the same terminal). The launcher writes what the command writes there to your terminal (the pty does no output processing, `stty -opost`), but relays no keys and leaves your terminal in its mode (keys of `| less` stay with less, and `&` does not stop). The command still sees a terminal (colors, width) of your terminal's size; when the size changes while `sclaude` / `sbx` is in the foreground, or before a stopped one is resumed, the pty follows and the launcher sends SIGWINCH to the command's process group. When the command ends, the launcher shows the output written so far (waiting at most a second) and closes the pty. The output pty is write-only, and the command has no controlling terminal (`/dev/tty` fails)
  - On the way, the launcher passes only text and the control sequences common commands use, and removes the rest, so that the command cannot make your terminal answer (cursor position `ESC[6n`, terminal type `ESC[c`, window title `ESC[21t` and so on): no keys are relayed, so the answer would stay in your terminal's input and the outer shell would read it. Passed are printable ASCII, BEL, BS, HT, LF, VT, FF and CR; valid UTF-8 but C1 controls (U+0080-U+009F); CSIs with parameters of digits, `;` and `:` only, no intermediate bytes, at most 256 bytes, ending with one of `m` (colors), `A`-`H`, `f`, `d` (cursor movement), `J`, `K`, `X` (erasing), `@`, `P`, `L`, `M` (inserting and deleting), `S`, `T` (scrolling), and `s`, `u` without parameters (saving and restoring the cursor); `ESC[?25h` and `ESC[?25l` (showing and hiding the cursor); `ESC[?7h` and `ESC[?7l` (turning auto-wrap on and off); `ESC 7`, `ESC 8`, `ESC M`; `ESC (` / `ESC )` with one character (character sets, from `tput sgr0` for one); and OSC 8 links to `http://` and `https://` URIs (see below). Everything else is removed whole: other CSIs and ESC sequences, other OSC, DCS, APC, PM and SOS strings (up to ST, BEL, CAN, SUB or the next ESC; a string never ended takes the rest of the output with it), and other control characters. Invalid UTF-8 becomes U+FFFD (`�`). So OSC 52 (the clipboard), OSC 7 (the cwd), window titles, links to other schemes (`file:` and so on) and other terminal features do not work there: start the command in pty mode, or write the output to a pipe or a file (which the launcher does not change), when you need them. When something was removed, the launcher writes how many and the first five (escaped) to its log (`~/.local/state/local-sandbox/log/launcher.log`, `output pty of fd N: removed or replaced ...`)
    - An OSC 8 (`ESC]8;params;URI` ended with ST or BEL) passes when its params and URI are printable ASCII but space (0x21-0x7E; percent-encode the rest), the params are at most 256 bytes and the URI at most 2083 bytes, and the URI is empty (the end of a link) or starts with `http://` or `https://` (in any case) and something after it. It is written again ended with ST, with only the first non-empty `id=` of the params (none for the end of a link). Other OSC 8 are removed like other OSCs
    - When the output pty ends (the command has ended, or the launcher closes it), the launcher sets back what the command may have left changed, so that the outer shell does not run with it: a link that may be open (`ESC]8;;ESC\`, only after a failed write, below), the colors and attributes (`ESC[0m`), the cursor hidden (`ESC[?25h`), the G0 character set (`ESC(B`) and auto-wrap off (`ESC[?7h`), in this order, after the command's output (where a link left open is already ended, below), and before the launcher's own warnings. It writes only those that a sequence it passed may have changed and none passed afterwards set back for sure (an SGR of `0` and `;` only, `ESC[?25h`, `ESC ( B`, `ESC[?7h`), without checking how the terminal was before the start. `ESC 8` and `ESC[u` count as changing the colors, G0 and auto-wrap (they restore what `ESC 7` / `ESC[s` saved), and when a write of the output to the terminal failed, all four count as changed and a link counts as open (part of it may have reached the terminal: the start of a link without its end, for one) until a passed end of a link (`ESC]8;;ESC\`, the one the launcher adds to a piece of output too) ends it. It writes them however the command ended (killed with SIGKILL too), but not when the launcher itself is killed, and not in pty mode. What `ESC 7` saved is left as it is. The launcher logs what it set back (`output pty of fd N: the command may have left ... changed; ...`). It waits until they are written: on a stalled terminal it stops there, as it does for the command's output. In the background of a terminal with `stty tostop` (or whose settings cannot be read), the launcher does not write them, so that it ends instead of being stopped (tty output), and logs `not set back (the background with tostop)`: the outer terminal may be left with them changed (`reset` sets it back). Its warnings at the exit are then only in the launcher log, too. Without `tostop`, a launcher ending in the background writes them to the terminal even when another program (vim, less) is in the foreground there, whose screen may then show wrong colors or a cursor it hid until it draws again
    - On your terminal a link is open only while the launcher writes the command's output: when what it writes ends with a link left open (the command started one and has not ended it), the launcher ends it there (`ESC]8;;ESC\`), and starts the same link again before the next output of the command. So what others write in between (the outer shell's prompt and your keys while the command runs with `&` or is stopped with Ctrl-Z, the other output pty, the outer shell after the command ends) is no link. When a write of the output to the terminal fails, a link may be left open on the terminal until the output pty ends, where the launcher ends it (above); in the background of a terminal with `stty tostop` it is not ended then, and may stay open after the command ends. A link written in more than one piece (the command wrote it slowly, or a long output) is shown as more than one link with the same URI: without an `id`, some terminals underline the pieces apart when you point at them
  - So programs that read keys (prompts, pagers, anything opening `/dev/tty`) do not work there. `PAGER`, `GIT_PAGER` and `GH_PAGER` are set to `cat` (over `setEnv` and `env`), so git, gh and programs that fall back to `PAGER` (`man` and the AWS CLI with their default settings, for example) print everything without a pager
    - When stdout is a terminal (the output pty), a pager still starts in these cases, shows the first screen and ends, and the rest of the output is lost. When stdout is a pipe or a file, less prints everything without waiting for keys, so nothing is lost
      - You pass a program's own pager variable with `setEnv` or `env` (`MANPAGER`, `AWS_PAGER`, `BAT_PAGER` and so on). With `MANCOLOR`, `man` ignores `PAGER` and starts `/usr/bin/less`
      - A configuration file the sandbox can read sets a pager
      - The program starts less (or more) itself
    - To avoid it, start the command with stdin and stdout on the terminal, in the foreground (pty mode), when you need keys; turn the program's pager off (`aws --no-cli-pager`, `man -P cat`); or pipe the output (`sbx man ls | cat`)
  - The command leads a session of its own. Ctrl-C, Ctrl-\ and the hang-up of the terminal reach the launcher, which passes them to the command's process group. Ctrl-Z stops the command's group (SIGSTOP) and the launcher, and `fg` / `bg` resume both. The command cannot set the terminal back when stopped by SIGSTOP: if it left auto-wrap off (`ESC[?7l`) or the cursor hidden (`ESC[?25l`) on the terminal of stdout or stderr, the launcher writes `ESC[?7h` / `ESC[?25h` before it stops, after the output written so far (output the command wrote but the launcher has not shown yet comes after `fg`), so that the outer shell has them on; on `fg` it writes `ESC[?7l` / `ESC[?25l` again, unless the command wrote that mode itself meanwhile. Likewise, if it left the colors or attributes (SGR) or the G0 character set (`ESC ( 0`, line drawing) changed, the launcher writes `ESC[0m` / `ESC(B` each time it stops, and on `fg` writes them again as the command left them: `ESC[0m` and the SGRs it wrote since its last reset, and its last `ESC ( x`. After `ESC 8` / `ESC[u` (which restore saved attributes the launcher does not know), or when the SGRs since the last reset pass 4096 bytes (as with a command that closes each attribute, such as `ESC[31m` ... `ESC[39m`, and never writes `ESC[0m`), it writes only the defaults, and the command shows with them until it writes its own. After `bg` it does not write them again (the outer shell is in front); if `fg` sends no SIGCONT (as some shells do for a running job) they stay on (and the colors and G0 at the defaults) until the command writes them. In the background (`kill -TSTP %1`) nothing is written. The launcher tells whether it is in the foreground by its own terminal, and writes to both terminals when stdout and stderr are on different ones. It logs what it wrote. In pty mode the command gets SIGTSTP and sets the terminal back itself, as outside the sandbox. If the launcher is killed with SIGKILL (`timeout -k`, a process group killed by CI), the cleanup process (see below) ends the command and the rest of the sandbox; only if the cleanup process was not running is the command left: find it with `sbx-ps`
- The launcher's own messages on stderr (`sandbox: ...` errors and warnings, including those of the config check before the launcher starts) and the lines of its log may show names made in the sandbox (the entries of `extraWrite`, for one). Their control characters but LF are escaped, C0 and DEL as `\xNN` and C1 as `\uNNNN` (`\x1B`, `\u009B`), so that a name cannot send control sequences to your terminal. LF in a path with such a name is shown as `\x0A` too, so that the name cannot start a line that looks like the launcher's own. The errors of `sclaude` and `sbx` before the launcher starts (`sandbox: ...`, such as for the directory of `-C`) are one line each and escaped the same way, all their LF included, with the bytes that are not valid UTF-8 as `\xNN`. `\` and other characters are kept as they are, so the escaped form of a name can be the same as another name. What srt writes to the console in the launcher's process (its debug log with `SRT_DEBUG`, which shows hosts and paths) is escaped the same way. What it writes from the end of the command to the exit (when the proxy stops, for one) is also in the launcher log (`srt: ...`), and in the background of a terminal with `stty tostop` (or whose settings cannot be read) only there, so that the launcher ends instead of being stopped (tty output)
- When the terminal `sclaude` / `sbx` was started from is gone (the tab closed, ssh dropped), the command is ended even if it ignores SIGHUP, in pty mode or not. The launcher checks whether its terminal (those of its stdin, stdout and stderr that were terminals at start) is gone when it gets SIGHUP (and again every second, five times, while the terminal is still there), each time writing the command's output to the terminal fails (at most once a second), and, in pty mode, when the terminal input ends. Without pty mode, when stdout or stderr is a terminal, it also checks those every 5 seconds, so that a command which writes nothing is ended even if the launcher got no SIGHUP (the job was disowned with `&!` or `disown`, or started with `&` from a script that has exited): this costs one `/usr/bin/perl` run (a few milliseconds) every 5 seconds, and logs nothing while the terminal is there. A write may fail while the terminal is there (from an orphaned background process group, such as `(sbx cmd &)`, with `stty tostop`): the output is then dropped, the next output is tried again, and it is shown once writing works (after `stty -tostop`, for example). To check, `/usr/bin/perl` writes zero bytes to the terminal, which fails only once the terminal is closed, also after the shell that had it exited and macOS revoked it; it reads nothing, and does not stop a launcher in the background of a terminal with `stty tostop`. When it is gone, the launcher sends SIGHUP to the command's process group if it has not passed one for this hang-up, SIGTERM 2 seconds later and SIGKILL 3 seconds after that, each only while the command runs, and logs them. Then it exits as usual: the cleanup process ends the rest of the sandbox, and the proxy stops. Warnings at the exit cannot be shown, but are in the launcher log. The launcher log (`~/.local/state/local-sandbox/log/launcher.log`) has each SIGHUP the launcher gets (`hangup: got SIGHUP`) and each check with what started it and its result: `hangup: check (<trigger>): gone`, `alive`, or `cannot tell: <reason>` (`write failed: EBADF`, `cannot run perl: ...`, `no answer in 2s`, ...; the terminal then counts as there). The checks every 5 seconds and those for failed writes are logged only when the result differs from the last one of the same kind (those every 5 seconds never as `alive`), except during the checks after a SIGHUP. A SIGHUP while the terminal is there (`kill -HUP`) is only passed to the command, as before
  - To keep a command running after the terminal is closed, start it with `nohup sbx ...` (or `nohup sclaude ...`), not `sbx nohup ...` (which is ended). Started with SIGHUP ignored, the launcher does not take SIGHUP (it is not passed to the command), starts the command with SIGHUP ignored, and does not check the terminal. nohup writes the output to `nohup.out`
  - The launcher does not notice a closed terminal when it gets no SIGHUP (the job was disowned with `&!` or `disown`, for example) when only stdin is a terminal (`sbx cmd > log 2>&1 &!`: it does not check the terminal every few seconds then, and the command runs on as a disowned job outside the sandbox does), and in pty mode after Ctrl-Z and `bg` (the input is not read in the background) while the command writes nothing to the terminal. Then the command runs on
- In all cases the launcher appends rules to the profile srt generates, denying reads and writes of terminals other than its ptys (your terminal and other tabs, for example; every terminal when the sandbox gets none) and typing into a terminal (TIOCSTI, which could type commands into the outer shell). The ptys cannot be opened by their paths. When you upgrade srt, check that the shape of the profile `lib/profile.mjs` relies on has not changed (if it has, the launcher refuses to start)
- Descriptors other than stdin, stdout and stderr that `sclaude` / `sbx` inherit are not passed to the sandbox
- New terminals (pty) cannot be opened inside the sandbox (`script`, expect, tests using node-pty and so on fail)
- The sandbox works in its own place for clones and worktrees (the sandbox's repos, `~/.local/share/local-sandbox/repos/github.com/`). It cannot write the outside repos (`~/repos/src/github.com/` and so on). Git outside never reads files the sandbox wrote and never runs in the sandbox's repos (see "The sandbox's repos" below)
- When the command ends, the launcher has every other process of that sandbox killed, including the ones detached with `setsid` or out of the command's process group, in pty mode or not. Before the command, a small cleanup process (`/usr/bin/perl lib/reaper.pl`) starts in the same sandbox, out of the command's session; when told to (or when the launcher goes away, even killed with `kill -9`, which ends a command still running too), it sends SIGKILL with `kill(-1)` until no live process is left in the sandbox. macOS delivers those signals only within the same sandbox (one per start of `sclaude` / `sbx`), so other sandboxes and processes outside are not touched. It acts only after checking that it runs in a sandbox of local-sandbox that cannot signal outside. It usually takes about 0.1 seconds
  - If it cannot do so (the cleanup process was killed by a process in the sandbox, could not start, did not answer within 5 seconds (a stopped one is continued first), or could not end them within 3 seconds), the launcher prints `sandbox: warning: the processes left in the sandbox may still run: ...` after the command's output and logs it; the exit code stays the command's. Then processes may be left: they have no network, and keep the profile of the version that started them. They cannot use any terminal once `sclaude` / `sbx` has exited. List them with `sbx-ps` (see "Processes in the sandbox" below)
  - Outside the sandbox, `ps` shows the cleanup process (`/usr/bin/perl`) of each running `sclaude` / `sbx`, and so does `sbx-ps` when it searches by the markers (with the helper; it has no `LOCAL_SANDBOX=1` to be found by the environment)
- The sandbox can write only the sandbox's repos, its own directories, and the files you allow with `extraWrite`. Where this README says "a place the sandbox can write", it means `~/.local/share/local-sandbox/`, `/tmp/claude` (`/private/tmp/claude`), `~/.claude/debug`, `~/.npm/_logs`, and every `extraWrite` `dir` (as a whole). srt lets the sandbox write `~/.claude/debug` and `~/.npm/_logs` unless `denyRead` covers them (the default `denyRead` does, and `claudeReadable` can open `~/.claude/debug` again); they are counted whether or not the sandbox can write them now. When this README says that the way to a file used outside (a file git reads for signing, gpg, your config file, `caCerts`, `claudePath`, `command` of values, a PATH directory) must not go through a place the sandbox can write, it must not go through `/System/Volumes/Data` either: the data volume's other name of `/Users`, `/private` and others, which the checks by path cannot tell apart. Write the paths (and the symlinks on the way) as `/Users/...`. Places with no other name, such as `/home` (a symlink to `/System/Volumes/Data/home`), cannot be used there
- Commit signing is delegated to the launcher, which signs with your current gpg key. The key never enters the sandbox. At start the launcher reads `user.signingkey` and gpg from your git config as git reads it outside a repository, with `/usr/bin/git`: the system config, `$XDG_CONFIG_HOME/git/config`, `~/.gitconfig` (or `GIT_CONFIG_GLOBAL`), and their `include.path`. `includeIf "gitdir:..."` and `"onbranch:..."` do not match there, so a key chosen per repository or branch is not used, and `includeIf "hasconfig:..."` sees only the `remote.*.url` of that config. `GIT_CONFIG` is ignored, as `git commit` ignores it
- If the way to any file this reads goes through a place the sandbox can write (as for `command` of values: every step of the path and of each symlink's target), signing is refused whatever the file holds (git may open a file more than once). This covers the start files above, `GIT_CONFIG_SYSTEM`, and the target of every `include.path` and `includeIf.*.path`, matched or not; a missing one is fine unless the way to it goes through such a place. Includes with `~user/` or `%(prefix)/` are refused. An extraWrite `dir` counts as a whole. If reading the config fails or takes more than 30 seconds, signing fails with the reason
- gpg (the last of `gpg.program` and `gpg.openpgp.program`, as git decides it; default `gpg`) is found and checked on every signing like `command` of values: a name is found in PATH without the directories skipped for `command` of values, and the way to the file must not go through a place the sandbox can write. gpg runs with that PATH. If the last value is empty or one of the keys has no value (git cannot sign then either), the check fails, or gpg cannot start (it is not executable, for one), is killed by a signal, or prints too much, signing fails with the reason (also in the launcher log). If gpg ends without reading the whole commit (no secret key, for one), signing fails with gpg's own message and the launcher keeps running

## Usage

```sh
sclaude [claude args...]           # start Claude Code in the sandbox
sbx <command> [args...]            # run a command in the sandbox (e.g. sbx npm test)
sclaude -C <dir> [claude args...]  # start in <dir> of the sandbox's repos (the outer shell does not cd)
sbx -C <dir> <command> [args...]   # likewise (e.g. sbx -C <worktree> git status)
SBX_ORGS=example-org sclaude       # narrow the organizations to use (the first is the default)
```

- The command runs in the directory you started from. The exit code is the inner command's
- `-C <dir>` is accepted only as the first argument. It refuses to start unless `<dir>` really is under the sandbox's repos. Resume a session with `sclaude -C <dir> --resume`
- It refuses to start if the current directory is under `~/.local/share/local-sandbox/`. Do not `cd` there in an outer shell
- `-C` works once the sandbox's repos exist. The first time, start once without `-C` from an outside directory
- If the sandbox replaces `repos/github.com` with a symlink, every start with `-C` is refused. Start once without `-C` from an outside directory, and the launcher recreates it
- At every start the launcher rewrites some places under `~/.local/share/local-sandbox/` (the copies of settings and memory, the links of `claudeReadable`). It never follows a directory the sandbox replaced on the way there. If a running sandbox changes such a place while the launcher is writing it, the start fails with `... was changed while the launcher was preparing it`. Start again
- The same holds for the walk of the `extraWrite` places at start and exit: the launcher never follows a directory replaced on the way under `extraWrite` (it enters each directory from `/` one step at a time). If one is replaced while it walks, the start fails with the same message, and at exit it only warns
- `sclaude` adds `--add-dir <the sandbox's repos>` and a guide to cloning and creating worktrees in the sandbox's repos (`--append-system-prompt-file`) to Claude Code's arguments (not for subcommands). The confirmation of `--add-dir` ("Adding a new directory") shows at every start, because the answer lasts only for the session. To skip it, set `trustSandboxRepos` in `config.json` to true (see the table below). A session started in an outside directory can also edit files in the sandbox's repos
- The `settings.json` of Claude Code in the sandbox is a copy made from `~/.claude/settings.json` at every start (without the deny rules of "Settings of Claude Code outside" below). Restart after changing it outside. Changes made inside (`/config` and so on) are lost at the next start. It refuses to start if `~/.claude/settings.json` cannot be read as JSON
- If a token cannot be obtained, the launcher shows the `hint` of the config. Fix it outside the sandbox (the next request succeeds without restarting)
- `sclaude` refuses to start without an `inject` entry for Claude Code's API (see "Credentials")
- Your `claude` command is unchanged

### git and gh in the sandbox

- You cannot push to `main` or `master`. Merging through REST, updating refs directly, and committing or deleting files directly are refused too. Merge outside the sandbox
- You can push only to repositories of the configured organizations (`github.orgs` in the config). SSH remotes do not work
- gh uses the token of the owner of origin. Choose another with `SBX_GH_ORG=<org>` (`GHTKN_APP=<org>/write` works too)
- Signatures cannot be verified (`git log --show-signature` and so on)
- If you use aqua, `aqua policy allow` in the sandbox works only for policy files in the sandbox's repos, and the records stay across starts. The records of the outside are copied at every start: allow (or deny) other policy files, such as those in the outside repos, outside the sandbox

### The sandbox's repos

- They live in `~/.local/share/local-sandbox/repos/github.com/<owner>/<repo>+worktrees/` (the hub is `.bare`, worktrees are next to it). Inside the sandbox, refer to it as `$SBX_REPOS`. Plain clones (`<owner>/<repo>`) are fine too
- `ghq get` clones there without configuration: the launcher sets `GHQ_ROOT` to `~/.local/share/local-sandbox/repos` in the sandbox. To change it, set `GHQ_ROOT` with `setEnv`, or list it in `env` to pass the outside value (usually a place the sandbox cannot write). Hosts other than github.com go to `repos/<host>/` and need `allowedDomains`. `ghq get -p` does not work (SSH)
- In the sandbox you can clone, `wt switch -c`, `git rebase`, `git push -u`, `gh pr checkout`, use submodules and so on. To create a hub, clone bare into `$SBX_REPOS/<owner>/<repo>+worktrees/.bare`, set `remote.origin.fetch` to `+refs/heads/*:refs/remotes/origin/*` (do not skip it), fetch, and add worktrees next to it. To make worktrunk (`wt`) create worktrees there, set `WORKTRUNK_WORKTREE_PATH` with `setEnv` (see "Configuration")
- `.claude/`, `.vscode`, `.idea`, hooks and git config can be edited in the sandbox. All sandboxes share the sandbox's repos
- `sclaude -C <dir>` copies the auto memory of the same repository outside (`<outerRepos>/<owner>/<repo>+worktrees/.bare` or `<outerRepos>/<owner>/<repo>`)
  - Only from a directory that exists outside under that exact name. The sandbox names its directories, and different names can share Claude Code's memory directory (`My/Org-x` and `My-Org/x`), so a name with no repository outside copies nothing
  - A candidate is not used if there is a symlink below the `outerRepos` entry (the entry itself may be a symlink), if its letter case differs from the real directory (clone with the same name as outside), or if it is below an `extraWrite` dir. Skipped candidates are written to `~/.local/state/local-sandbox/log/launcher.log`
- Outside (you, Claude Code outside, editors and tools outside) never runs git in, opens, or `cd`s into the sandbox's repos and the other places the sandbox can write (everything under `~/.local/share/local-sandbox/`, and `/tmp/claude` (`/private/tmp/claude`) itself and below). Git and editors outside would run the git config, hooks, `.claude/` and `.vscode/` settings the sandbox wrote. Nothing enforces this
  - The zsh prompt outside (Powerlevel10k's gitstatus) and direnv run just by `cd`
  - Mind tools that inherit the cwd: splits, new tabs and workspaces of terminal multiplexers, session restore, and terminals that follow OSC 7. Processes in the sandbox can report any path as the cwd to the terminal with OSC 7
  - Do not open paths of the sandbox's repos printed by the sandbox in an outside editor through terminal links (the editor's language server would run there)
  - When you need git there (to remove a worktree, for example), run it in the sandbox, like `sbx -C <dir> git ...`. For `/tmp/claude` and so on, start a sandbox from an outside directory and `cd` there inside it
- To see changes made in the sandbox outside, push them to GitHub from the sandbox and read the PR, or fetch them in an outside clone. Do not fetch from the sandbox's repos as a remote

### Settings of Claude Code outside

To tell Claude Code outside the rules above, set these two by hand (the launcher never writes `~/.claude`). Neither is complete (they cannot stop it from ignoring the rules, or commands written in forms the patterns do not match).

Add to `~/.claude/CLAUDE.md`:

```markdown
Outside the sandbox (no environment variable `SBX_REPOS`), do not run commands (git, builds and tests (`make -C`, `go -C`, `npm --prefix` and so on), editors, `claude` and so on) with their cwd or target under `~/.local/share/local-sandbox/` or in `/tmp/claude` (`/private/tmp/claude`) itself and below, do not `cd` there, and do not inspect files there with LSP tools or write them with Edit or Write (reading is fine). Passing the sandbox's repos (under `~/.local/share/local-sandbox/repos/github.com/`) to `sclaude -C` and `sbx -C` is fine. When git or the like is needed there, run it in the sandbox, like `sbx -C <dir> git ...`. Elsewhere, start a sandbox from an outside directory and `cd` there inside it. This does not apply inside the sandbox (where `SBX_REPOS` is set).
```

Add these patterns to `permissions.deny` in `~/.claude/settings.json` (replace `<user>` with your user name). For each command, write the `~/`, `$HOME/` and absolute forms, and `/tmp/claude` (`/private/tmp/claude`) itself and below. Do not write a prefix like `/tmp/claude*`: it would match `/tmp/claude-<uid>`, the temporary directory of Claude Code outside. They are confirmed to be denied inside compound commands too (`echo x && git -C ...`).

```json
{
  "permissions": {
    "deny": [
      "Bash(cd ~/.local/share/local-sandbox*)",
      "Bash(cd $HOME/.local/share/local-sandbox*)",
      "Bash(cd /Users/<user>/.local/share/local-sandbox*)",
      "Bash(cd /tmp/claude)",
      "Bash(cd /tmp/claude *)",
      "Bash(cd /tmp/claude/*)",
      "Bash(cd /private/tmp/claude)",
      "Bash(cd /private/tmp/claude *)",
      "Bash(cd /private/tmp/claude/*)",
      "Bash(git -C ~/.local/share/local-sandbox*)",
      "Bash(git -C $HOME/.local/share/local-sandbox*)",
      "Bash(git -C /Users/<user>/.local/share/local-sandbox*)",
      "Bash(git -C /tmp/claude)",
      "Bash(git -C /tmp/claude *)",
      "Bash(git -C /tmp/claude/*)",
      "Bash(git -C /private/tmp/claude)",
      "Bash(git -C /private/tmp/claude *)",
      "Bash(git -C /private/tmp/claude/*)",
      "Bash(git --git-dir=~/.local/share/local-sandbox*)",
      "Bash(git --git-dir=$HOME/.local/share/local-sandbox*)",
      "Bash(git --git-dir=/Users/<user>/.local/share/local-sandbox*)",
      "Bash(git --git-dir=/tmp/claude)",
      "Bash(git --git-dir=/tmp/claude *)",
      "Bash(git --git-dir=/tmp/claude/*)",
      "Bash(git --git-dir=/private/tmp/claude)",
      "Bash(git --git-dir=/private/tmp/claude *)",
      "Bash(git --git-dir=/private/tmp/claude/*)",
      "Bash(git --git-dir ~/.local/share/local-sandbox*)",
      "Bash(git --git-dir $HOME/.local/share/local-sandbox*)",
      "Bash(git --git-dir /Users/<user>/.local/share/local-sandbox*)",
      "Bash(git --git-dir /tmp/claude)",
      "Bash(git --git-dir /tmp/claude *)",
      "Bash(git --git-dir /tmp/claude/*)",
      "Bash(git --git-dir /private/tmp/claude)",
      "Bash(git --git-dir /private/tmp/claude *)",
      "Bash(git --git-dir /private/tmp/claude/*)",
      "Bash(git --work-tree=~/.local/share/local-sandbox*)",
      "Bash(git --work-tree=$HOME/.local/share/local-sandbox*)",
      "Bash(git --work-tree=/Users/<user>/.local/share/local-sandbox*)",
      "Bash(git --work-tree=/tmp/claude)",
      "Bash(git --work-tree=/tmp/claude *)",
      "Bash(git --work-tree=/tmp/claude/*)",
      "Bash(git --work-tree=/private/tmp/claude)",
      "Bash(git --work-tree=/private/tmp/claude *)",
      "Bash(git --work-tree=/private/tmp/claude/*)",
      "Bash(git --work-tree ~/.local/share/local-sandbox*)",
      "Bash(git --work-tree $HOME/.local/share/local-sandbox*)",
      "Bash(git --work-tree /Users/<user>/.local/share/local-sandbox*)",
      "Bash(git --work-tree /tmp/claude)",
      "Bash(git --work-tree /tmp/claude *)",
      "Bash(git --work-tree /tmp/claude/*)",
      "Bash(git --work-tree /private/tmp/claude)",
      "Bash(git --work-tree /private/tmp/claude *)",
      "Bash(git --work-tree /private/tmp/claude/*)",
      "Bash(make -C ~/.local/share/local-sandbox*)",
      "Bash(make -C $HOME/.local/share/local-sandbox*)",
      "Bash(make -C /Users/<user>/.local/share/local-sandbox*)",
      "Bash(make -C /tmp/claude)",
      "Bash(make -C /tmp/claude *)",
      "Bash(make -C /tmp/claude/*)",
      "Bash(make -C /private/tmp/claude)",
      "Bash(make -C /private/tmp/claude *)",
      "Bash(make -C /private/tmp/claude/*)",
      "Bash(go -C ~/.local/share/local-sandbox*)",
      "Bash(go -C $HOME/.local/share/local-sandbox*)",
      "Bash(go -C /Users/<user>/.local/share/local-sandbox*)",
      "Bash(go -C /tmp/claude)",
      "Bash(go -C /tmp/claude *)",
      "Bash(go -C /tmp/claude/*)",
      "Bash(go -C /private/tmp/claude)",
      "Bash(go -C /private/tmp/claude *)",
      "Bash(go -C /private/tmp/claude/*)",
      "Bash(npm --prefix ~/.local/share/local-sandbox*)",
      "Bash(npm --prefix $HOME/.local/share/local-sandbox*)",
      "Bash(npm --prefix /Users/<user>/.local/share/local-sandbox*)",
      "Bash(npm --prefix /tmp/claude)",
      "Bash(npm --prefix /tmp/claude *)",
      "Bash(npm --prefix /tmp/claude/*)",
      "Bash(npm --prefix /private/tmp/claude)",
      "Bash(npm --prefix /private/tmp/claude *)",
      "Bash(npm --prefix /private/tmp/claude/*)",
      "Edit(~/.local/share/local-sandbox/**)",
      "Edit(//tmp/claude/**)",
      "Edit(//private/tmp/claude/**)",
      "Write(~/.local/share/local-sandbox/**)",
      "Write(//tmp/claude/**)",
      "Write(//private/tmp/claude/**)"
    ]
  }
}
```

Entries containing `.local/share/local-sandbox`, and entries where `/tmp/claude` is followed by `/`, a space, `)`, `*`, `:`, `"`, `'` or the end of the string, are removed from the `settings.json` of Claude Code in the sandbox.

### What you do outside the sandbox

- Creating directories under `extraWrite` (the sandbox can write only files matching its patterns)
- docker, terminal multiplexers and so on
- Logging in to the tools that issue tokens, `gh auth`, pushing to organizations not configured, merging PRs
- Editing `.claude/` (skills and so on), `.vscode` and `.idea` of the outside repos

## Install and update

local-sandbox is released as archives for macOS on Apple silicon and for Linux (x64 and arm64; see "Linux" for what it needs first). An archive holds the launcher as an executable (with the [Bun](https://bun.com/) runtime and srt in it), the scripts used in the sandbox and the default settings. You need no clone, Node.js or Bun.

The launcher handles your credentials outside the sandbox, so verify the archive before you extract it, and extract it in a place the sandbox cannot write.

### Install

```sh
(
  set -eu
  version=v0.1.0
  dir=~/.local/lib/local-sandbox/$version
  archive=local-sandbox_darwin_arm64.tar.gz # Linux: local-sandbox_linux_amd64.tar.gz or local-sandbox_linux_arm64.tar.gz
  tmp=$(mktemp -d)
  gh release download "$version" -R szksh-lab/local-sandbox -p "$archive" -D "$tmp"
  gh attestation verify "$tmp/$archive" \
    --repo szksh-lab/local-sandbox \
    --signer-workflow szksh-lab/local-sandbox/.github/workflows/release.yaml \
    --source-ref refs/heads/main
  [ "$(tar -xOzf "$tmp/$archive" local-sandbox/VERSION)" = "$version" ]
  mkdir -p "$dir" ~/.local/bin
  tar -xzf "$tmp/$archive" -C "$dir" --strip-components 1
  rm -rf "$tmp"
  for c in sclaude sbx sbx-ps; do ln -sfn "$dir/bin/$c" ~/.local/bin/$c; done
)
```

- `gh attestation verify` checks that the release workflow of this repository built the archive from `main`. Do not leave out `--source-ref`: code in a sandbox can push tags and branches, but not `main`. `sclaude` and `sbx` do not verify anything when they start
- Keep the files of the archive together. `bin/sclaude` alone does not work
- Any place works if the sandbox cannot write it. `sclaude` and `sbx` refuse to start if the directory overlaps a place the sandbox can write (`~/.local/share/local-sandbox/`, `/tmp/claude`, `~/.claude/debug`, `~/.npm/_logs` or a `dir` of `extraWrite`; either one in the other), or if a file is missing or is a link out of the directory. They also refuse if it overlaps a place an `extraWrite` entry of an earlier start let the sandbox write (see `extraWrite` in "Configuration"): it is such a place or below one, it contains the entry's `dir`, or it contains such a place (`~/notes/ls` with `~/notes` and `*/*`). This is checked at start and again in the lock, as the launcher reads the files of the directory after it
- The executable is not signed with an Apple Developer ID, so macOS may block an archive downloaded with a browser. Use `gh` as above

### Update

Install the new version in its own directory in the same way; the last command points the links at it. Running sandboxes keep the version they were started with. Remove the directory of an old version only after its `sclaude` and `sbx` have exited: a running sandbox uses the files there (commit signing fails without them). `sbx-ps` shows which versions are running.

### Moving from `sbx-approve`

Older versions were installed from a clone with `sbx-approve`, which is gone. Your configuration, the sandbox's repos, the settings of Claude Code in the sandbox and the tokens of `mcpOAuth` are kept.

1. If you use aqua and got ghtkn only from the `aqua.yaml` of local-sandbox, add it to your own aqua configuration (`AQUA_GLOBAL_CONFIG`, for example). Value commands no longer use that file (see "Credentials")
2. Install a release as above. It replaces the links in `~/.local/bin`
3. End the `sclaude` and `sbx` started from the old copies (see "Checking for processes of old versions")
4. Remove the old copies: `rm -rf ~/.local/state/local-sandbox/installed ~/.local/state/local-sandbox/current ~/.local/bin/sbx-approve`. Do not remove the other files in `~/.local/state/local-sandbox/`

If the `dir` of an `extraWrite` entry contains the install directory, change one of them.

### Test (maintainers)

The CI of pull requests runs on Linux, because GitHub's macOS runners are often not available. It lints, runs the unit tests, builds the Linux archives and starts real sandboxes from them (`scripts/smoke-test.sh`) on each supported version of Ubuntu and CPU. It tests nothing of macOS, and it does not check that you did. Run everything on a Mac with Apple silicon before you merge a pull request, except one that changes only documents. Merge the latest `main` into its branch first:

```sh
bun install --frozen-lockfile --ignore-scripts
bun test
scripts/build.sh
scripts/smoke-test.sh
```

- On Linux, run `scripts/build-pty.sh` before `bun test` (it needs `g++`), and have what "Linux" lists, `expect` and `python3`
- Run them outside the sandbox: a sandbox cannot start another. The code of the pull request then runs with your permissions, so read the diff first. If you do not trust the author, run them only after you have found nothing harmful in it
- Renovate merges its updates without this, those of srt and Bun too. So run the same on the head of `main` before you release

### Release (maintainers)

Test the head of `main` on a Mac (see "Test"). Push a tag on it, then run the `release` workflow on `main`:

```sh
git fetch origin main
git tag -s v0.1.0 -m v0.1.0 origin/main
git push origin v0.1.0
gh workflow run release.yaml --ref main -f version=v0.1.0
```

It fails if the tag is not of the head of `main`. It tests, builds, attests and publishes a prerelease. It publishes only if the tests of macOS and of every Linux archive pass. One job runs on a macOS runner: if none takes the job, re-run the failed job. Pushing a tag alone releases nothing.

Users trust what is built from `main`, so check what was merged before you release. The proxy refuses pushes to `main` and merges through REST from the sandbox, but not merges through GraphQL (see "Remaining risks"): unless `main` requires an approval, code in a sandbox with a token for this repository can merge a pull request.

### Dependency alerts (maintainers)

GitHub does not read `bun.lock`, so the `dependency_submission` workflow sends the packages in it to the dependency graph at every push to `main` and once a week. Dependabot alerts then cover transitive dependencies too.

- If an alert does not affect local-sandbox, dismiss it with a reason and a comment
- To send the packages again, run the workflow on `main` (`gh workflow run dependency_submission.yaml --ref main`). Don't re-run an old run: it sends the packages of its old commit
- GitHub disables the workflow after 60 days without activity in the repository. Enable it again with `gh workflow enable dependency_submission.yaml`

## Processes in the sandbox (`sbx-ps`)

This describes macOS. On Linux only the table is the same (see "Linux").

`sbx-ps` lists your processes in local-sandbox's sandboxes, running or left after `sclaude` / `sbx` exited (detached with `setsid`, for one). The launcher ends the processes of a sandbox when `sclaude` / `sbx` exits (see "Overview"), so use it when the launcher warned that some may still run, when the launcher itself was killed, and after an update (processes of versions without the cleanup process). Run it outside the sandbox; inside it refuses with exit code 1.

```
$ sbx-ps
PID    STARTED                   FOUND_BY  VERSION           COMMAND
75521  Thu Dec 24 08:12:55 2026  marker    v0.2.0 (current)  /Users/me/.local/bin/claude --add-dir ...
76816  Wed Dec 23 21:00:01 2026  marker    v0.1.0            /bin/sleep 3600
75639  Thu Dec 24 08:12:59 2026  env       unknown           fdev-mcp-server server terraform
```

It prints `no sandbox processes` if there are none. The exit code is 0 either way.

- `FOUND_BY` `marker`: the launcher adds rules to the profile that mark the sandbox and the version that started it (`~/.local/state/local-sandbox/marker/`: `local-sandbox` and the version's own file cannot be read from the sandbox). `sbx-ps` asks macOS (`sandbox_check`) which processes have them, so they are found even with the environment cleared. The marks never change while the process runs, and the sandbox cannot write the marker files
- `FOUND_BY` `env`: processes in a sandbox with `LOCAL_SANDBOX=1` in their environment (`ps -E`), for versions without markers. `VERSION` is taken from `SBX_VERSION` (`SBX_SRC_DIR` for copies of `sbx-approve`), which the process itself holds. These are hints only:
  - processes that cleared their environment are not found
  - macOS `ps -E` does not show the environment of system commands (`/bin/sleep`, `bash`, `zsh`...), so those are not found either (node and others are)
  - processes in other sandboxes with `LOCAL_SANDBOX=1` in their arguments may be listed
- `VERSION`: the release (`v0.1.0`), or the name of the copy under `~/.local/state/local-sandbox/installed/` for versions installed with `sbx-approve`. `(current)` marks the version of the `sbx-ps` you ran; `unknown` when it cannot be told. `env` rows never get `(current)`, because a process can rewrite its own environment
- Processes the sandbox had launchd start (`open -a`, for one) run outside the sandbox and are not listed
- `sbx-ps` takes the list of pids and then checks them one by one, so a process that keeps changing its pid (forking and ending the parent every few milliseconds) can slip through. Leftover processes that just run are found
- Searching by the markers needs the helper `libexec/sandbox-check` of the archive. Without it, or without the marker files (they are created when `sclaude` or `sbx` starts), `sbx-ps` warns and searches by the environment only. Then the current version's processes are listed as `env` too, and those whose `VERSION` is the current version get `(current?)`. Without the helper, processes outside any sandbox with `LOCAL_SANDBOX=1` in their arguments may be listed too
- If a process could not be checked, its pid is printed to stderr

### Checking for processes of old versions

After an update, run `sbx-ps`, end the rows that are neither `(current)` nor `(current?)` with `kill <pid>`, and run `sbx-ps` again to see them gone.

- Between versions with markers: if `sbx-ps` prints none of the warnings (no helper, no marker files, pids it could not check), and no row lacks `(current)`, no process of an old version with markers is left (unless it evades `sbx-ps` as described above)
- Processes of versions without markers (before `sbx-ps`) are found only by their environment, so the check above cannot rule them out. To be sure, restart the Mac once after the first update to a version with markers

## Linux

It works on Ubuntu 24.04 and 26.04, on x64 (with AVX2, which Bun needs) and arm64. Other distributions, WSL2 and containers are not tested. srt confines the sandbox with [bubblewrap](https://github.com/containers/bubblewrap) (namespaces and mounts) and seccomp instead of Seatbelt.

### What it needs

Install the tools. They are used from `/usr/bin` only, not from PATH:

```sh
sudo apt-get install -y bubblewrap socat ripgrep
```

By default, Ubuntu does not let programs without privileges make the namespaces a sandbox needs. Allow it for `/usr/bin/bwrap`, once:

<!-- The CI runs this block. -->
```sh
sudo tee /etc/apparmor.d/local-sandbox-bwrap >/dev/null <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile local-sandbox-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
EOF
# Ubuntu 26.04 has a profile of its own for bwrap, which refuses what the sandbox needs.
if [ -e /etc/apparmor.d/bwrap-userns-restrict ]; then
  sudo ln -sf /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
  sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict || true
fi
sudo apparmor_parser -r /etc/apparmor.d/local-sandbox-bwrap
```

- `kernel.apparmor_restrict_unprivileged_userns` can stay on
- Landlock, which Ubuntu's kernels have on by default, is needed too
- This weakens a protection of the whole machine: any program can then get a user namespace with privileges in it through `bwrap`, which makes more of the kernel reachable for an attack. Ubuntu restricts them for that reason
- local-sandbox never changes these settings. If something is missing, `sclaude` and `sbx` say what and exit with 1; they never run the command without a sandbox. They refuse to run as root

### What is different

- What `denyRead` lists is hidden: it looks missing or empty. Also hidden by default are `~/.local/share/keyrings`, `/run/user`, `/media`, and the startup files of bash (`~/.bashrc`, `~/.bash_profile`, `~/.bash_login`, `~/.profile`), which would change the sandbox's PATH
  - The sandbox sees the entries the home directory, and every directory that contains a path to hide or a place the sandbox writes (`~/.config`, `~/.local/share` and so on), had when it started. What is made directly in them later is not seen, and of a file replaced there the old contents are seen, until you start again. Below other directories (`~/repos`) changes are seen at once
  - This keeps a path in the home directory hidden also when it is made or replaced later. Outside the home directory (or where a symlink in `denyRead` leads there) only what is there at the start is hidden: if it is replaced while the sandbox runs, or made, the sandbox can read it, and the launcher warns. `/run/user` and `/media` belong to root, so that they are not replaced
  - Each of those entries takes a mount, of which there can be about 3000. If there are more, the launcher refuses to start and names the directories
  - `denyRead` takes paths, not patterns
  - It refuses to start in a directory that is hidden (below `/media`, for one)
- Files given as stdin, stdout and stderr (`sbx cmd <in >out`) are relayed through pipes, because the sandbox could open them again and write the input, or read what the output file had. The command cannot seek in them. If a file cannot be written (a full disk), `sbx` says so, and exits with 1 if the command succeeded. What the command left in the pipe of the input can still be read from the file by the next command (`while read -r l; do sbx ...; done <list`). A directory is refused
- Terminals can be opened in the sandbox (`script`, tests using a pty). They are its own. In pty mode `tty` prints `/dev/console`
- localhost is the sandbox's own: a server started in the sandbox can be reached from the same sandbox, and nothing outside can be reached or reaches in
- Unix sockets cannot be used (ssh-agent, docker, D-Bus), nor can the kernel's keyrings
- Processes of the sandbox do not see others. When the command ends, or the launcher is killed, the kernel ends them all: there is no cleanup process, and nothing is left for `sbx-ps` to find. `FOUND_BY` of `sbx-ps` is `tree`: a descendant of the `bwrap` the launcher started
- What is mounted outside while the sandbox runs (sshfs, a disk) is not seen in it until you start again
- gpg cannot ask for a passphrase in the terminal while the sandbox uses it (`GPG_TTY` is ignored in pty mode): the sandbox would get some of the keys. Signing works if gpg-agent has the passphrase already (sign something outside first), or with a graphical pinentry
- When the records of `aqua policy allow` changed outside, starting a sandbox takes them away from the sandboxes already running. Start those again
- `SHELL` in the sandbox is zsh if `/bin/zsh` exists, else bash
- `env`, `claudeEnv`, `setEnv` and `placeholderEnv` cannot have names starting with `LD_`, or `GLIBC_TUNABLES`
- `mcpOAuth` opens the browser with `xdg-open`. Where there is none, open the URL it prints
- `extraWrite` is not supported: `sclaude` and `sbx` refuse to start with it
- `mcpOAuthCallbackPort` is not supported: with `keepAuthorization` the launcher warns, and Claude Code in the sandbox cannot receive the redirect. Use `mcpOAuth`

Remaining risks on Linux only:

- Named pipes outside that the sandbox sees (in `/tmp`, for one) can be read, which takes what was written for another reader. They cannot be written
- The files of srt for one start are in `/tmp/local-sandbox-<pid>-<random>/` and can be read in every sandbox of yours, with the key of the CA the proxy uses for that sandbox. No other sandbox trusts that CA

## Configuration

The launcher reads two files and merges them:

1. `config.json` in the install directory (the defaults)
2. `${XDG_CONFIG_HOME:-~/.config}/local-sandbox/config.json` (yours, optional)

Arrays in your file are appended to the defaults (you cannot remove a default entry, such as a `denyRead` path). Other keys replace the defaults. Unknown keys and invalid values stop the launcher. The way to your file must not go through a place the sandbox can write, as for `command` of values (the launcher refuses to start if it does, even when the file is missing).

```json
{
  "github": {
    "orgs": ["your-org"],
    "token": { "command": ["ghtkn", "get", "-f", "json", "-m", "30m", "{org}/write"], "format": "json", "tokenField": "access_token", "expiresField": "expiration_date" }
  },
  "extraWrite": [{ "dir": "~/notes/tasks", "files": ["*/*.md"] }],
  "outerRepos": ["~/repos/src/github.com"],
  "setEnv": { "WORKTRUNK_WORKTREE_PATH": "{SBX_REPOS}/{{ owner }}/{{ remote_repo }}+worktrees/{{ branch }}" }
}
```

| key | merge | meaning |
|-----|-------|---------|
| `github` | replaced | `orgs`: organizations you can push to and whose tokens are used (the first is the default; narrow with `SBX_ORGS`). `token`: the value command printing the token of `{org}`. Without organizations, GitHub is read without a token and nothing is written (see "Credentials") |
| `inject` | appended | Headers to add to requests to other APIs (see "Credentials") |
| `caCerts` | appended | CA certificates to trust: `{"path": "..."}` or `{"command": [...]}` printing PEM. Used by the proxy and in the sandbox. Elements that fail are skipped, and so are duplicates and certificates among the standard roots. A `path` whose way goes through a place the sandbox can write (as for `command` of values) stops the launcher |
| `claudePath` | replaced | The `claude` to run in the sandbox (default: `claude` in PATH, found as a name of `command` of values). The way to it must not go through a place the sandbox can write, as for `command` of values. It is checked at start, and again with the record of earlier starts read in the lock |
| `allowedDomains` | appended | Destinations allowed to connect to (non-empty strings) |
| `writeAllow` | appended | (host, path) pairs where methods other than GET and HEAD are allowed, besides GitHub and `inject`. With `keepAuthorization`, the sandbox's `Authorization` is kept (for HTTP MCP servers authenticated with OAuth) |
| `denyRead` | appended | Paths that cannot be read from inside the sandbox (non-empty strings) |
| `claudeReadable` | appended | What Claude Code in the sandbox can read under `~/.claude`. `plugins/data` (where plugins may store tokens) is not included |
| `claudeJsonKeys` | appended | Keys of `~/.claude.json` copied for the sandbox (non-empty strings). From `mcpServers`, `headers`, `headersHelper`, and `env` entries whose names look like tokens or secrets are removed |
| `trustSandboxRepos` | replaced | If true, the sandbox's repos are trusted in the settings of Claude Code in the sandbox, and the confirmation of `--add-dir` of `sclaude` is not shown (default false). Claude Code passes the trust of a parent directory down, so every repository cloned in the sandbox opens without the trust confirmation, and its hooks, MCP servers and skills run in the sandbox without confirmation and can use the GitHub token the sandbox can use (added by the proxy). No code runs outside. If you set it to true, look at `.claude/` and `.mcp.json` before opening an untrusted repository (someone else's PR, for example) |
| `env`, `claudeEnv` | appended | Names of environment variables passed into the sandbox (non-empty strings; `claudeEnv` only for `sclaude`). They also reach the bash that runs srt's command outside the sandbox, so names that change its behaviour are refused (a start error): names not in the form of a plain variable name (exported functions such as `BASH_FUNC_env%%`), names starting with `BASH`, `ENV`, `SHELLOPTS`, `PS4`, `POSIXLY_CORRECT`, `CDPATH`, `GLOBIGNORE`, `IFS` |
| `mcpOAuth` | appended | HTTP MCP servers authenticated with OAuth whose tokens the launcher keeps and the proxy adds: `[{"url": "https://..."}]` (see "MCP servers"). `sclaude` only |
| `mcpOAuthCallbackPort` | replaced | The port for the MCP OAuth redirect of Claude Code in the sandbox, for servers not in `mcpOAuth` (see "MCP servers"). Opened only when a `writeAllow` entry has `keepAuthorization`. `null` opens no port. Not supported on Linux |
| `outerRepos` | replaced | The outside repositories, where memory is copied from for `sclaude -C` and the only places the launcher runs git (default empty). They cannot be in or contain a place the sandbox can write |
| `extraWrite` | replaced | Not supported on Linux. Files outside the sandbox's own places the sandbox can write: `[{"dir": "...", "files": ["*/*.md"]}]`. `dir` is an absolute path, resolved to its real path at start; it cannot have `*?[]` or a segment starting with `.`, or be in a git dir or the launcher's and the sandbox's directories. `files` are patterns relative to `dir`, where `*` matches within a segment; `**`, `?`, `[]`, `..` and segments starting with `.` are refused. Files whose names start with `.` (and anything under such directories) are never writable. At start and exit the launcher removes symlinks on the way of the patterns, and refuses to start if an entry has `*?[]` in its name or a directory matches the last segment (srt would then allow everything below it). The real path of `dir` is decided at start and used at exit too; directories that are missing or cannot be entered are skipped. It refuses to start if the way to `dir` (following symlinks, and whether or not the steps exist) goes through a place the sandbox can write: a path matching a pattern of an `extraWrite` entry (or below it), or the sandbox's directories (`~/.local/share/local-sandbox/`, `/tmp/claude`, `~/.claude/debug`, `~/.npm/_logs`). Letter case is not told apart. For example `~/notes` with `*.md` and `~/notes/x.md` are refused together, because the sandbox could make `~/notes/x.md` a symlink to anywhere; `~/notes` with `*.md` and `~/notes/tasks` are fine. It also refuses to start if the way goes through `/System/Volumes/Data`, the data volume's other name of `/Users`, `/private` and others that the checks by path cannot tell apart: write the paths (and the symlinks on the way) as `/Users/...`. Places with no other name, such as `/home` (a symlink to `/System/Volumes/Data/home`), cannot be used. The entries of earlier starts are checked too: at every start the launcher adds the real `dir` and `files` of each entry to `~/.local/state/local-sandbox/extra-write-history.json` (never removed, as processes left from those starts may still write with the old profile), and refuses to start if the way to `dir` goes through a symlink in a place a recorded entry let the sandbox write, or if the real path decided at start is not below such a place on the way (it was replaced since, or the way goes back out of it with `..` in an absolute `dir`; `..` in a `~/` dir is joined as text first). For example, after `~/notes` with `*` is removed and `~/notes/sub` is added, the start fails if `~/notes/sub` is a symlink. Remove such a symlink if you did not make it, or write the real path it points to as `dir` if you did. Only starts since this check are recorded, and the record is matched by path: after moving or copying a directory that was an `extraWrite` place (`mv`, `cp -a`, sync tools), check the symlinks in it yourself. Removing the record file forgets the earlier entries. If the file cannot be read, used or written, the launcher refuses to start. The places a recorded entry let the sandbox write are also places the sandbox can write for the other checks (`command` of values, gpg, `claudePath`, `caCerts` paths, your config file, the git config files of signing, the install directory), regular files included: a start refused for such a place says which entry let the sandbox write it |
| `setEnv` | replaced | Environment variables set in the sandbox, as `{"NAME": "value"}`. `{SBX_REPOS}` in values is replaced with the sandbox's repos. The names refused for `env` and names starting with `SBX_` are refused. The launcher's own variables win. `setEnv` overrides the default `GHQ_ROOT` (see "The sandbox's repos"), and `env` overrides `setEnv` |
| `claudeSystemPrompt` | replaced | Text appended to the guide `sclaude` gives Claude Code in the sandbox. `{SBX_REPOS}` is replaced with the sandbox's repos |

## Credentials

Every credential is a *value command*: a command run outside the sandbox that prints the value.

| key | meaning |
|-----|---------|
| `command` | The command and its arguments (no shell). The first is a name, found in PATH without the directories skipped (below), or an absolute path (`~/` is expanded). The way to the file must not go through a place the sandbox can write: every step of the path, and of the target of each symlink on the way (with `..` taken as the OS does), must be outside `~/.local/share/local-sandbox/`, `/tmp/claude`, `~/.claude/debug`, `~/.npm/_logs`, every `extraWrite` `dir` (as a whole) and the places the `extraWrite` entries of earlier starts let the sandbox write (the paths matching their patterns, and below them; see `extraWrite` in "Configuration"), even when a symlink in such a place points outside now (the sandbox could point it elsewhere later), and even for a regular file (the sandbox, or a process left from such a start, could have written it). Letter case is not told apart. This is checked on every run, with the record of earlier starts read again for each run (a run fails if it cannot be read), and the final file must exist. The record is matched by path: after moving or copying a directory that was an `extraWrite` place, check what is in it yourself. The way must not go through `/System/Volumes/Data` either (see "a place the sandbox can write" above). The found path is run as it is (aqua's proxies need their names) |
| `format` | `text` (stdout, trimmed) or `json` |
| `tokenField` | For `json`, where the value is (`a.b.c`) |
| `expiresField` | For `json`, where the expiry is (optional): an ISO 8601 string or epoch milliseconds |
| `cacheSeconds` | Without an expiry, how long a value is reused (default 300). `0`: taken once at start |
| `hint` | What to show when the value cannot be obtained (optional) |

- The PATH to find a name in, which the commands also run with, is yours without relative directories and without the directories the way to which goes through a place the sandbox can write, or that cannot be read (missing ones included), or that have a symlink the way to which goes through such a place (whatever it points to, even nothing). A directory in which an `extraWrite` entry of an earlier start let the sandbox create files (a pattern's last segment names entries directly in it: its `dir` with a one-segment pattern, or a directory below it whose steps match the other segments) is left out too, whatever is in it now: the sandbox, or a process left from that start, could put a command there. The commands may start other commands by name, and such a symlink would run what the sandbox puts there. A directory the way to which goes through `/System/Volumes/Data` is left out too, missing or not. The directories skipped for being unreadable, for a symlink, or for `/System/Volumes/Data` (not missing ones, unless through `/System/Volumes/Data`) are written to `~/.local/state/local-sandbox/log/launcher.log` (`PATH: skipped <dir>: <reason>`; for `caCerts` at start, to the terminal) and in the error when a name is not found. This is checked each time a command runs, gpg signs, and `claude` is found at start; each directory and reason is logged once per process
- Commands run in `~/.local/state/local-sandbox/` with that PATH, and fail after 30 seconds. If you use aqua, the versions are those of your own configuration (`AQUA_GLOBAL_CONFIG`, for example). Their output is never logged
- A value with an expiry is refreshed 10 minutes before it; until it expires, the old value is used if refreshing fails. Refreshes are tried at most once per 30 seconds
- Every value a mode uses is taken once at start; the launcher refuses to start if one cannot be obtained

### GitHub

`github.token.command` runs once per organization, with `{org}` replaced. The example in "Configuration" uses [ghtkn](https://github.com/suzuki-shunsuke/ghtkn); anything printing a token works (`["gh", "auth", "token"]` with `format` `text`, for example). Writes are limited as described in "git and gh in the sandbox", whatever the token can do.

### Other APIs (`inject`)

Each element adds headers to requests to one URL: the https requests on port 443 to its host, under its path, of any method. The host is added to `allowedDomains`. The sandbox's own credential headers (`Authorization`, `Cookie` and so on) are removed from those requests.

| key | meaning |
|-----|---------|
| `url` / `urlEnv` | The URL, or the name of the variable holding it. For `sclaude`, `env` of `~/.claude/settings.json` is taken over the environment (Claude Code in the sandbox does the same). An element whose variable is unset is skipped. GitHub hosts, schemes other than https and ports other than 443 stop the launcher |
| `modes` | `claude` (`sclaude`) and/or `exec` (`sbx`). Default `["claude"]` |
| `headerLines` | A value command printing `Name: value` lines |
| `headers` | `[{"name": "...", "prefix": "Bearer ", "value": <value command>}]`, or `"fixed": "..."` for a non-secret value |
| `placeholderEnv` | Non-secret variables passed into the sandbox when the element is used (Claude Code refuses to start without a credential) |

`sclaude` needs an element for the API Claude Code uses: the proxy removes credentials and denies writes elsewhere, so Claude Code cannot reach its API or log in inside the sandbox. To tell Claude Code the URL, pass the variable with `claudeEnv`. `ANTHROPIC_CUSTOM_HEADERS` is always empty in the sandbox.

An example for an API gateway that takes the claude.ai login of Claude Code outside (macOS keychain) and extra headers. Not verified for other setups, such as an Anthropic API key (`x-api-key`):

```json
{
  "claudeEnv": ["ANTHROPIC_BASE_URL"],
  "inject": [
    {
      "urlEnv": "ANTHROPIC_BASE_URL",
      "headerLines": { "command": ["/usr/bin/printenv", "ANTHROPIC_CUSTOM_HEADERS"], "cacheSeconds": 0 },
      "headers": [
        {
          "name": "Authorization",
          "prefix": "Bearer ",
          "value": {
            "command": ["/usr/bin/security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
            "format": "json",
            "tokenField": "claudeAiOauth.accessToken",
            "expiresField": "claudeAiOauth.expiresAt",
            "hint": "start claude outside the sandbox to log in again"
          }
        }
      ],
      "placeholderEnv": { "ANTHROPIC_AUTH_TOKEN": "sbx-placeholder" }
    }
  ]
}
```

On Linux Claude Code keeps the login in a file, which `denyRead` hides from the sandbox. Use this `value` instead (not verified with a real login):

```json
{
  "command": ["/bin/sh", "-c", "exec cat ~/.claude/.credentials.json"],
  "format": "json",
  "tokenField": "claudeAiOauth.accessToken",
  "expiresField": "claudeAiOauth.expiresAt",
  "hint": "start claude outside the sandbox to log in again"
}
```

The launcher never refreshes the claude.ai token; it reads the keychain (or the file) again when the token is about to expire. If it expires while you are not using Claude Code outside, start `claude` outside to refresh it.

## Tools

- The launcher needs no `node`. Environment variables starting with `BUN_` are ignored and not passed on, because they change what the Bun runtime in the executable does
- `claude` is found by the launcher (or `claudePath`); `gh` in the sandbox is found in the sandbox's PATH (`~/.local/bin` is not in it)
- aqua is optional. If its root directory exists, the sandbox gets its own `AQUA_ROOT_DIR` (`~/.local/share/local-sandbox/aqua/`) and a copy of the outside `policy allow` records. Its `policies` is a symlink to `~/.local/share/local-sandbox/aqua-policies/`, which the launcher writes at every start, keeping the records of the sandbox's repos. Older versions used `~/.local/share/local-sandbox/cache/aqua/`: it is moved at the first start, and can be removed if an older version made it again

## Locations

| path | contents | from the sandbox |
|------|----------|------------------|
| the install directory (`~/.local/lib/local-sandbox/<version>/`, for example) | the launcher | readable, not writable |
| `~/.local/state/local-sandbox/` (gh, npmrc, corp-ca.pem (`caCerts`), the signing socket) | settings the launcher writes | readable, not writable |
| `~/.local/state/local-sandbox/zdotdir/<pid>-<random>/` | the zsh startup files of one sandbox (`ZDOTDIR`), removed when its launcher exits | readable, not writable |
| `~/.local/state/local-sandbox/marker/` | the empty marker files of `sbx-ps` | readable, not writable (except `local-sandbox` and the version's own file, which cannot be read) |
| `~/.local/state/local-sandbox/log/` | the launcher's log | not readable |
| `~/.local/state/local-sandbox/mcp-oauth/` | the tokens of `mcpOAuth` and the clients the launcher registered | not readable |
| `~/.local/share/local-sandbox/claude/` | the config directory of Claude Code in the sandbox (`CLAUDE_CONFIG_DIR`) | writable |
| `~/.local/share/local-sandbox/tmp/`, `cache/` | `TMPDIR` and Claude Code's temporary directory (`CLAUDE_CODE_TMPDIR`), caches of Go and npm | writable |
| `~/.local/share/local-sandbox/aqua/` | the sandbox's `AQUA_ROOT_DIR` (if aqua is used) | writable (not the directory itself) |
| `~/.local/share/local-sandbox/aqua-policies/` | aqua's `policy allow` records (if aqua is used) | writable only under the path of the sandbox's repos |
| `~/.local/share/local-sandbox/repos/github.com/` | the sandbox's repos (`SBX_REPOS`) | writable |
| `~/repos/src/github.com/` and so on | the outside repos | readable, not writable (except `extraWrite`) |

- Each launcher writes the zsh startup files of its sandbox in a directory of its own, so that a zsh started in a sandbox uses the values (the signing socket, the organizations, PATH) of the launcher that started it, not those of the last one started. The directories of launchers that were killed are removed at the next start
- The signing socket is also a path of its own for each start (`~/.local/state/local-sandbox/sign-<pid>-<random>.sock`), so that the processes left by a killed launcher cannot use the signing server of a later launcher that gets the same pid. The sockets of launchers that are no longer running, including `sign-<pid>.sock` of older versions, are removed at the next start
- `~/.local/state/local-sandbox/zdotdir/.zshenv` and `.zshrc` were shared by all the sandboxes of older versions. They are no longer written. Remove them once no process of an older version is left (see "Checking for processes of old versions")

## MCP servers

### `mcpOAuth` (recommended)

For HTTP MCP servers authenticated with OAuth, list them in `mcpOAuth`. The launcher authenticates outside the sandbox and the proxy adds `Authorization: Bearer <token>` to the requests to them (any method, on port 443, under the path of `url`). The tokens never enter the sandbox.

```json
{
  "mcpOAuth": [
    { "url": "https://mcp.example.com/mcp/slack" },
    { "url": "https://mcp.example.com/mcp/jira" }
  ]
}
```

- Authentication: when a request comes to a server with no usable token, the launcher opens the authorization URL in your default browser (also printed to the terminal and the log). It finds the authorization server from the server's Protected Resource Metadata, registers itself as a client (dynamic client registration; servers without it are not supported), and uses PKCE. The redirect is received on `127.0.0.1` outside the sandbox
- The launcher's own requests for this follow `HTTPS_PROXY` of the environment. The HTTPS requests from the sandbox, including the ones to the MCP servers, do not: srt connects to their hosts directly
- The first `sclaude` opens one browser tab per server without a token. Claude Code usually gives up connecting first and shows the server as failed: finish the authentication in the browser, then choose the server in `/mcp` and select Reconnect. If you select Reconnect before finishing, the request waits for the authentication (up to 2 minutes), but Claude Code may show the server as failed again: finish the authentication and select Reconnect again
  - Do not select Authenticate: it makes Claude Code in the sandbox start OAuth of its own (see below), which may open another consent tab for the same server
- If you closed the launcher's tab or consented in a wrong one, the authentication keeps waiting until 5 minutes after it started. Find the last `opening the authorization URL of <server> <URL>` line of the server in `~/.local/state/local-sandbox/log/launcher.log` (the times are UTC)
  - If no `the authentication of <server> failed` or `authenticated <server>` line follows it, and the `sclaude` of its `[pid]` is still running, open that URL yourself and consent
  - Otherwise (after `the authentication of <server> failed - the authentication timed out`, for example), select Reconnect at least 30 seconds after the failure: it opens a new tab
- Only one authentication per server runs at a time across every `sclaude`. After a failure, the server is not authenticated again for 30 seconds (requests get 503 meanwhile)
- Tokens are refreshed with the refresh token before they expire, in the background. If the server refuses the token (it was revoked), Claude Code in the sandbox may start its own OAuth (which fails) and mark the server as needing authentication: start `sclaude` again
- Consent only in a tab the launcher opened. Tell it by the redirect URI:
  - The launcher opens the URL it writes to `~/.local/state/local-sandbox/log/launcher.log` (`opening the authorization URL of <server> <URL>`) and to the terminal of the `sclaude` that started the authentication (`sandbox: authenticate <server> in the browser: <URL>`; Claude Code may draw over it). The log is shared by every `sclaude`: look at the last line of the server
  - Its `redirect_uri` is `http://127.0.0.1:<port>/callback`, with a port that changes every time. In the URL it is percent-encoded: `redirect_uri=http%3A%2F%2F127.0.0.1%3A<port>%2Fcallback`
  - Consent only if the redirect URI shown on the consent page or in the tab's URL matches it, port included (the address bar may change after a redirect to a login page). `127.0.0.1` alone does not prove the tab is the launcher's: code in the sandbox can use it in a redirect URI too. The tab of Claude Code in the sandbox (Authenticate in `/mcp`) usually has `http://localhost:...`. Close a tab that does not match without consenting
  - If you cannot tell, close every consent tab of the server and open the URL from the log yourself (if the authentication is no longer waiting, select Reconnect as above)
  - If you consent in a wrong tab, the launcher's authentication does not finish by it. If `mcpOAuthCallbackPort` is open (only when a `writeAllow` entry has `keepAuthorization`), code in the sandbox receives the authorization code
- Tokens are kept in `~/.local/state/local-sandbox/mcp-oauth/` (not readable from the sandbox), shared by every `sclaude`. Remove the directory to log out or to authenticate again
- The host of an `mcpOAuth` server cannot be in `writeAllow` (`sclaude` refuses to start): Claude Code in the sandbox could run OAuth of its own there and get tokens of its own. Refusing client registration is not enough: Claude Code may need none, because it can use a URL as its client ID (Client ID Metadata Document). So list in `mcpOAuth` every MCP server of that host you use; the others are refused. An authorization server whose endpoints the sandbox could write to (a host in `writeAllow`, or under an `mcpOAuth` or `inject` target) fails the authentication
- Claude Code in the sandbox may still start OAuth of its own for an `mcpOAuth` server (for example after the server refused the token) and open a consent page. It fails at the token exchange: the sandbox cannot write to the token endpoint of the authorization server (the proxy refuses it with 403), so no token enters the sandbox. The launcher's authentication works only while this holds (see the previous item)
- At start, `sclaude` removes from the sandbox's Claude Code the tokens it got before for the `mcpOAuth` servers, and its records of servers needing authentication. Tokens it got before are not revoked by this: revoke them on the server if you can

### `keepAuthorization`

For HTTP MCP servers on other hosts, you can instead add them to `writeAllow` with `keepAuthorization` to keep `Authorization`. OAuth is then done inside the sandbox, and the token is readable by code in the sandbox.

- The OAuth redirect is received only on one port, `mcpOAuthCallbackPort` in `config.json` (default 47391, `MCP_OAUTH_CALLBACK_PORT`). It is opened only when a `writeAllow` entry has `keepAuthorization`: elsewhere the proxy removes `Authorization`, so tokens got in the sandbox are of no use. It is the only port the sandbox can listen on, and other services on localhost cannot be reached. Seatbelt's `localhost` matches every address, so this port may be reachable from the LAN (it listens only during authentication). If two `sclaude` authenticate at once, the later one fails to take the port
- Without `keepAuthorization` entries, the port is closed even if `mcpOAuthCallbackPort` is set (the launcher log says so). Set it to `null` to keep it closed with `keepAuthorization` entries too

## Remaining risks

Those of Linux only are in "Linux".

The main ones:

- Code in the sandbox can operate GitHub within the App's permissions with the token the proxy adds. GraphQL writes (`mergePullRequest`, `createCommitOnBranch` and so on) cannot be narrowed by path, so it can merge or commit to the default branch too (use branch protection)
- Commits made in the sandbox are signed with your gpg key too. Review PRs before merging
- Code in the sandbox can use the `mcpOAuth` servers with your permissions through the proxy (it cannot read the tokens). It can make the launcher start an authentication and open a browser tab (per server, at most once per 30 seconds after a failure). It can also open a consent page itself (with a URL as the client ID, as Claude Code can, which needs no client registration, or with a client it registered before, for example); if you consent and `mcpOAuthCallbackPort` is open (only when a `writeAllow` entry has `keepAuthorization`), it receives the authorization code, which it can exchange for tokens from anywhere that reaches the token endpoint. The tokens of `keepAuthorization` servers are readable in the sandbox
- If people or tools outside the sandbox (git, editors, Claude Code outside, the shell prompt) read and run the contents of the sandbox's repos (git config and hooks, `.claude/`, `.vscode`, Makefile, `aqua.yaml`, package scripts and so on), code runs there. "Settings of Claude Code outside" tells Claude Code outside, but cannot block everything
- If you open a sandbox's session with `claude --resume` outside and its cwd is in the sandbox's repos, Claude Code outside may run the hooks in `.claude/settings.json` the sandbox wrote
- Changes the sandbox pushed to GitHub run code when you pull or check them out and run them outside. Review PRs before merging
- A command that ignores SIGHUP keeps running after its terminal is closed if the launcher does not notice it: when the launcher got no SIGHUP (the job was disowned with `&!` or `disown`, or started with `&` from a script that has exited) and only stdin is a terminal (`sbx cmd > log 2>&1 &!`), or in pty mode after Ctrl-Z and `bg` while the command writes nothing to the terminal (see "Overview"). With `nohup sbx ...` it keeps running on purpose
- The cleanup process runs in the same sandbox as the command, so a process in the sandbox can kill it, stop it, or control it (through its task port) and make it answer that all ended. A process that keeps changing its pid may also slip through its last check. The launcher warns when the cleanup process is gone, does not answer (kept stopped, for one) or refuses, but not when it was made to lie. Processes left then (detached with `setsid`, or out of the command's process group, such as jobs of a shell in the sandbox) keep running. They have no network, but can keep writing the places the sandbox can write (the sandbox's repos, its caches, `extraWrite`), where the next sandbox or you may read it. Symlinks they make in `extraWrite` places are removed only by the scans of starts and exits that still have the entry; after the entry is removed, the record of earlier entries keeps a new `dir` from going through them (see `extraWrite` in the config table). They cannot read or write your terminal: the sandbox never gets it, and the ptys the launcher gave it are closed. Check with `sbx-ps`
- Output can make the terminal answer (`ESC[6n` and so on). In pty mode the answer goes to the command in the sandbox, which is meant to read it, and the launcher drops the answers that come after the command ended or stopped (see "Overview"). That check relies on your terminal: the outer shell may still read an answer if the terminal does not answer the launcher's query within a second (also when the command made it busy with a lot of output, or left it in a state that ignores the query, such as VT52 mode or 8-bit answers (S8C1T); the launcher warns then), if it answers out of order (a multiplexer that passes some queries on to the terminal outside and answers the status query itself), if it puts characters the command chose (an ESC) into an answer, or if it reads 8-bit C1 controls. Answers to what the command wrote while the launcher was in the background (after `bg`) or when the launcher ended in the background, and with stdin and stdout on different terminals, are not checked (later checks do not wait for them either). Reports the command turned on and left on (mouse `ESC[?1000h`, focus `ESC[?1004h`) are input, not answers: the outer shell reads them (the command cannot choose what they say). Without pty mode the launcher removes such sequences from what goes through its output ptys, but not from output written to a pipe or a file: `sbx cmd | less -R`, or `cat` of a file the sandbox wrote, sends it to your terminal as it is. The filter also expects your terminal to decode its input as UTF-8: a terminal reading 8-bit C1 controls (0x80-0x9F) would see controls inside valid UTF-8 characters
- Output can show links (OSC 8) whose text differs from where they go (`https://github.com/...` shown, another site opened). In pty mode and through a pipe or a file this was so already; without pty mode the launcher passes `http` and `https` links too (see "Overview"). The launcher ends a link left open after each piece of output it writes (see "Overview"), but what the outer shell or the other output pty writes while one piece is still being written to a slow terminal can still be in the link. After a write of the output to the terminal failed, a link may stay open until the output pty ends, so what they write meanwhile can be in it too, and in the background of a terminal with `stty tostop` it may stay open after the command ends. Check where a link goes before you open it
- All sandboxes are treated as one trust domain. They share and can write the sandbox's repos, the config directory of Claude Code in the sandbox, and the package caches (`~/.local/share/local-sandbox/`), so what one sandbox planted runs in other sandboxes and later sessions. Only the boundary between the sandboxes and the outside is protected
  - Therefore `SBX_ORGS` is not a boundary. What a narrowed sandbox planted can be run by a sandbox that is not narrowed. Use it to reduce mistakes
  - Separate them per sandbox when you want different permissions per sandbox as a boundary; then not only the caches but also the worktrees and config directories must be separated
