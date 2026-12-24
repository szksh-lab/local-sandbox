// Linux: the first process of the command inside the sandbox.
//
//   inner-session <pty|nopty>
//
// - It adds a seccomp filter to srt's, for itself and everything after it.
// - It allows writing only below the places the sandbox writes (Landlock). A
//   read-only mount does not stop writing to a named pipe of a process outside,
//   and what is mounted outside after the start would be writable.
// - It runs the program in a process group of its own (the foreground group
//   in pty mode), so that keys and signals reach the command and not bwrap,
//   and Ctrl-Z can stop it: this process, in another group of the session,
//   keeps the group from being orphaned.
// - fd 3 is a socket to the launcher. It first sends two lists, the paths to
//   write below, and the program and its arguments, each item ended with a NUL.
//   On the command line of bwrap the program and its arguments would be one
//   argument, quoted several times, which may be 128 KiB at most:
//     <number of items> <bytes>
//     <the bytes>
//   Then it sends signals for the command, which it cannot reach from outside
//   the PID namespace, one per line:
//     sig <number>
//   and is told, one per line:
//     started, stop <signal>, cont
//   No pid is sent: the numbers mean other processes outside.
// - fd 4 is a socket to the launcher's signing. A child listens on the
//   loopback address, which the sandbox does not share with anything outside,
//   and relays each request (SBX_SIGN_ADDR tells gpg-sign where). Unix sockets
//   cannot be used in the sandbox.
//
// The command gets neither descriptor. It ends with the program's exit code,
// or 128 + the signal that ended it.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

#define CONTROL 3
#define SIGNING 4
#define SIGN_MAX (1024 * 1024)

#if defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define ARCH AUDIT_ARCH_AARCH64
#else
#error "unsupported architecture"
#endif

static void fail(const char *what) {
  fprintf(stderr, "sandbox: inner-session: %s: %s\n", what, strerror(errno));
  exit(125);
}

#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define SKIP_UNLESS(k, n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (k), 0, (n))
#define REFUSE BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)

// Refuses what srt's filter lets through:
// - the kernel keyrings: the user's keyring could be linked and read, even
//   from a new session keyring.
// - socketpair(AF_UNIX) of other types than SOCK_STREAM and SOCK_SEQPACKET: a
//   datagram socket (and SOCK_RAW, which the kernel makes one) can send to any
//   socket outside by its path. The two others cannot be connected again, and
//   ignore an address to send to. Rust's standard library uses SOCK_SEQPACKET to
//   start programs (timeout of Ubuntu 26.04).
// - system calls of another architecture (32-bit, x32), numbered differently.
static void add_filter(void) {
  struct sock_filter code[] = {
      LOAD(arch),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ARCH, 1, 0),
      REFUSE,
      LOAD(nr),
#if defined(__x86_64__)
      BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000, 0, 1),
      REFUSE,
#endif
      SKIP_UNLESS(SYS_add_key, 1),
      REFUSE,
      SKIP_UNLESS(SYS_request_key, 1),
      REFUSE,
      SKIP_UNLESS(SYS_keyctl, 1),
      REFUSE,
      SKIP_UNLESS(SYS_socketpair, 7),
      LOAD(args[0]),
      SKIP_UNLESS(AF_UNIX, 5),
      LOAD(args[1]),
      // Without SOCK_NONBLOCK and SOCK_CLOEXEC, as the kernel masks it.
      BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xf),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_STREAM, 2, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SOCK_SEQPACKET, 1, 0),
      REFUSE,
      ALLOW,
  };
  struct sock_fprog prog = {.len = sizeof code / sizeof code[0], .filter = code};
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) fail("PR_SET_NO_NEW_PRIVS");
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) < 0) fail("cannot add the seccomp filter");
}

static int write_all(int fd, const char *p, size_t n) {
  while (n > 0) {
    ssize_t w = send(fd, p, n, MSG_NOSIGNAL);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    p += w;
    n -= (size_t)w;
  }
  return 0;
}

static int read_all(int fd, char *p, size_t n) {
  while (n > 0) {
    ssize_t r = read(fd, p, n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    p += r;
    n -= (size_t)r;
  }
  return 0;
}

// One request at a time: "<length>\n<payload>" to the launcher, and the same
// back. The launcher answers each, after gpg has ended (it may ask for a
// passphrase), so only the client has a time limit.
static void relay_signing(int listener) {
  static char buf[SIGN_MAX + 1];
  for (;;) {
    int c = accept(listener, NULL, NULL);
    if (c < 0) {
      if (errno == EINTR || errno == ECONNABORTED) continue;
      _exit(1);
    }
    struct timeval limit = {.tv_sec = 10};
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
    setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof limit);
    size_t n = 0;
    ssize_t r = 0;
    while (n < sizeof buf) {
      r = read(c, buf + n, sizeof buf - n);
      if (r < 0 && errno == EINTR) continue;
      if (r <= 0) break;
      n += (size_t)r;
    }
    if (r < 0 || n > SIGN_MAX) {
      close(c);
      continue;
    }
    char head[32];
    int h = snprintf(head, sizeof head, "%zu\n", n);
    if (write_all(SIGNING, head, (size_t)h) < 0 || write_all(SIGNING, buf, n) < 0) _exit(1);
    size_t len = 0;
    for (;;) {
      char d;
      if (read_all(SIGNING, &d, 1) < 0) _exit(1);
      if (d == '\n') break;
      if (d < '0' || d > '9' || len > SIGN_MAX) _exit(1);
      len = len * 10 + (size_t)(d - '0');
    }
    while (len > 0) {
      size_t part = len < sizeof buf ? len : sizeof buf;
      if (read_all(SIGNING, buf, part) < 0) _exit(1);
      // The client may be gone: read the rest all the same.
      write_all(c, buf, part);
      len -= part;
    }
    close(c);
  }
}

static void start_signing(void) {
  int s = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  socklen_t len = sizeof a;
  if (s < 0 || bind(s, (struct sockaddr *)&a, len) < 0 || listen(s, 128) < 0 || getsockname(s, (struct sockaddr *)&a, &len) < 0) fail("cannot listen for signing");
  char addr[32];
  snprintf(addr, sizeof addr, "127.0.0.1:%d", ntohs(a.sin_port));
  if (setenv("SBX_SIGN_ADDR", addr, 1) < 0) fail("setenv");
  pid_t pid = fork();
  if (pid < 0) fail("fork");
  if (pid == 0) {
    // It must not keep the command's input and output open.
    for (int fd = 0; fd <= CONTROL; fd++) close(fd);
    relay_signing(s);
  }
  close(s);
  close(SIGNING);
}

// A list from the launcher, ended with NULL.
static char **read_list(void) {
  char head[64];
  size_t n = 0;
  for (;;) {
    if (n == sizeof head || read_all(CONTROL, head + n, 1) < 0) goto bad;
    if (head[n] == '\n') break;
    n++;
  }
  head[n] = '\0';
  size_t count, len;
  if (sscanf(head, "%zu %zu", &count, &len) != 2 || count == 0 || count > len) goto bad;
  char *buf = malloc(len);
  char **args = calloc(count + 1, sizeof *args);
  if (!buf || !args) fail("malloc");
  if (read_all(CONTROL, buf, len) < 0 || buf[len - 1] != '\0') goto bad;
  size_t i = 0;
  for (char *p = buf; p < buf + len; p += strlen(p) + 1) {
    if (i == count) goto bad;
    args[i++] = p;
  }
  if (i == count) return args;
bad:
  fprintf(stderr, "sandbox: inner-session: the launcher did not send the command\n");
  exit(125);
}

#define ON_FILES (LANDLOCK_ACCESS_FS_WRITE_FILE)
#define ON_DIRS                                                                                                        \
  (LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |                     \
   LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |                          \
   LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER)

static void allow_writing(int ruleset, int fd) {
  struct stat st;
  if (fstat(fd, &st) < 0) fail("fstat");
  struct landlock_path_beneath_attr rule = {.parent_fd = fd, .allowed_access = S_ISDIR(st.st_mode) ? ON_FILES | ON_DIRS : ON_FILES};
  if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0) < 0) {
    // An anonymous pipe, which needs no rule.
    if (errno != EBADFD) fail("landlock_add_rule");
  }
}

// Refuses writing anywhere but below paths, the sandbox's own /dev and /proc,
// and the terminals, devices (/dev/null) and named pipes the command gets to
// write to: /dev/stdout opens them again. The mounts stop most of it already.
static void restrict_writing(char **paths) {
  struct landlock_ruleset_attr attr = {.handled_access_fs = ON_FILES | ON_DIRS};
  int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
  if (ruleset < 0) fail("Landlock is needed (see \"Linux\" in README)");
  const char *own[] = {"/dev", "/proc"};
  for (size_t i = 0; i < 2 || paths[i - 2]; i++) {
    const char *p = i < 2 ? own[i] : paths[i - 2];
    int fd = open(p, O_PATH | O_CLOEXEC);
    if (fd < 0) fail(p);
    allow_writing(ruleset, fd);
    close(fd);
  }
  for (int fd = 0; fd < 3; fd++) {
    struct stat st;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || (flags & O_ACCMODE) == O_RDONLY || fstat(fd, &st) < 0) continue;
    if (S_ISCHR(st.st_mode) || S_ISFIFO(st.st_mode)) allow_writing(ruleset, fd);
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) fail("PR_SET_NO_NEW_PRIVS");
  if (syscall(SYS_landlock_restrict_self, ruleset, 0) < 0) fail("landlock_restrict_self");
  close(ruleset);
}

static void report(const char *line) {
  // The launcher may be gone: the line is lost, and nothing else changes.
  write_all(CONTROL, line, strlen(line));
}

static int passed_on(int sig) {
  switch (sig) {
  case SIGHUP: case SIGINT: case SIGQUIT: case SIGTERM: case SIGKILL:
  case SIGSTOP: case SIGCONT: case SIGWINCH:
    return 1;
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 2 || (strcmp(argv[1], "pty") != 0 && strcmp(argv[1], "nopty") != 0)) {
    fprintf(stderr, "usage: inner-session <pty|nopty>\n");
    return 125;
  }
  int pty = strcmp(argv[1], "pty") == 0;
  restrict_writing(read_list());
  char **args = read_list();
  add_filter();
  // The command must not control this process (ptrace, /proc/<pid>/fd).
  if (prctl(PR_SET_DUMPABLE, 0) < 0) fail("PR_SET_DUMPABLE");

  const int ignored[] = {SIGTTOU, SIGTTIN, SIGTSTP, SIGINT, SIGQUIT, SIGTERM, SIGHUP};
  const size_t n_ignored = sizeof ignored / sizeof ignored[0];
  for (size_t i = 0; i < n_ignored; i++) signal(ignored[i], SIG_IGN);
  start_signing();

  sigset_t chld;
  sigemptyset(&chld);
  sigaddset(&chld, SIGCHLD);
  if (sigprocmask(SIG_BLOCK, &chld, NULL) < 0) fail("sigprocmask");
  int children = signalfd(-1, &chld, SFD_CLOEXEC | SFD_NONBLOCK);
  if (children < 0) fail("signalfd");

  // Blocked until the child has the defaults back: a signal the launcher sent
  // already would be dropped while it is ignored.
  sigset_t all, before;
  sigfillset(&all);
  if (sigprocmask(SIG_BLOCK, &all, &before) < 0) fail("sigprocmask");
  pid_t child = fork();
  if (child < 0) fail("fork");
  if (child == 0) {
    // The parent does the same: whichever runs first, the group exists and
    // has the foreground before the program runs.
    setpgid(0, 0);
    if (pty) tcsetpgrp(STDIN_FILENO, getpid());
    close(CONTROL);
    for (size_t i = 0; i < n_ignored; i++) signal(ignored[i], SIG_DFL);
    sigdelset(&before, SIGCHLD);
    sigprocmask(SIG_SETMASK, &before, NULL);
    execv(args[0], args);
    fprintf(stderr, "sandbox: cannot run %s: %s\n", args[0], strerror(errno));
    _exit(127);
  }
  if (sigprocmask(SIG_SETMASK, &before, NULL) < 0) fail("sigprocmask");
  // EACCES: the child has exec'd (it did setpgid itself). ESRCH: it has
  // already ended.
  if (setpgid(child, child) < 0 && errno != EACCES && errno != ESRCH) fail("setpgid");
  if (pty && tcsetpgrp(STDIN_FILENO, child) < 0 && errno != ESRCH) fail("cannot give the pty to the program");
  report("started\n");

  char line[64];
  size_t n = 0;
  struct pollfd fds[] = {{.fd = children, .events = POLLIN}, {.fd = CONTROL, .events = POLLIN}};
  for (;;) {
    if (poll(fds, 2, -1) < 0) {
      if (errno == EINTR) continue;
      fail("poll");
    }
    if (fds[0].revents) {
      struct signalfd_siginfo info;
      while (read(children, &info, sizeof info) > 0) {}
      int status;
      while (waitpid(child, &status, WNOHANG | WUNTRACED | WCONTINUED) > 0) {
        if (WIFSTOPPED(status)) {
          char out[32];
          snprintf(out, sizeof out, "stop %d\n", WSTOPSIG(status));
          report(out);
        } else if (WIFCONTINUED(status)) {
          report("cont\n");
        } else {
          return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status);
        }
      }
    }
    if (fds[1].revents) {
      char c[256];
      ssize_t r = read(CONTROL, c, sizeof c);
      if (r < 0 && errno == EINTR) continue;
      // The launcher is gone. The kernel ends the sandbox then, but not when
      // it went while bubblewrap was starting. With this process apply-seccomp
      // ends, the first one of the PID namespace, and so every other.
      if (r <= 0) return 125;
      for (ssize_t i = 0; i < r; i++) {
        if (c[i] != '\n') {
          if (n < sizeof line - 1) line[n++] = c[i];
          continue;
        }
        line[n] = '\0';
        n = 0;
        int sig;
        if (sscanf(line, "sig %d", &sig) == 1 && passed_on(sig)) kill(-child, sig);
      }
    }
  }
}
