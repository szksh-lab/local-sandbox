// Linux: runs srt's command (outside the sandbox), for pty mode and not.
//
//   outer-session <launcher pid> <pty|nopty> <program> [args...]
//
// The launcher starts this as the leader of a new session, with stdin, stdout
// and stderr of the command, fds 3 and 4, the sockets to inner-session (see
// inner-session.c), and fd 5 with the options of bubblewrap (see
// linux-wrap.mjs), which are passed on as they are.
//
// - The kernel kills it when the launcher goes away, even by SIGKILL, and
//   then the program (bash and bwrap), and with bwrap the whole sandbox.
// - It joins a new session keyring: the sandbox would inherit the user's.
// - In pty mode it makes the pty (stdin) the controlling terminal.
// - stdin, stdout and stderr that are regular files are relayed through pipes.
//   A process in the sandbox could open a file it was given again by
//   /proc/self/fd/N, past the read-only mounts: write the file given as its
//   input, or read the one given as its output.
//
// It ends with the program's exit code, or 128 + the signal that ended it,
// after every process of the sandbox has ended and the output has been written
// to the files. If a file could not be read or written, it says so and does
// not end with 0. What the program left of the input is there for the next
// program that reads the file ("while read ...; done <file").
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/keyctl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static void fail(const char *what) {
  fprintf(stderr, "sandbox: outer-session: %s: %s\n", what, strerror(errno));
  exit(125);
}

// Ends this process when its parent does. The parent may have ended before.
static void die_with(pid_t parent) {
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) < 0) fail("PR_SET_PDEATHSIG");
  if (getppid() != parent) _exit(125);
}

static int is_file(int fd, struct stat *st) {
  if (fstat(fd, st) < 0) return 0;
  return S_ISREG(st->st_mode) || S_ISBLK(st->st_mode);
}

// What the process copying for each descriptor tells this one.
struct copy {
  int error;     // errno of a failure to read or write the file
  off_t written; // to the pipe or the file
};
static struct copy *told;

// Copies from to to until the end. After a failure to write (a full disk) the
// pipe ends: the command gets SIGPIPE, or EPIPE. SIGTERM ends this process only
// while it waits for the pipe, so that `written` is right.
static void copy_all(int from, int to, struct copy *c) {
  static char buf[64 * 1024];
  sigset_t none;
  sigemptyset(&none);
  for (;;) {
    ssize_t n = read(from, buf, sizeof buf);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) c->error = errno;
    if (n <= 0) _exit(0);
    for (ssize_t off = 0; off < n;) {
      ssize_t w = write(to, buf + off, (size_t)(n - off));
      if (w < 0 && errno == EINTR) continue;
      if (w < 0 && errno == EAGAIN) {
        struct pollfd p = {.fd = to, .events = POLLOUT};
        ppoll(&p, 1, NULL, &none);
        continue;
      }
      if (w < 0) {
        c->error = errno;
        _exit(0);
      }
      off += w;
      c->written += w;
    }
  }
}

// Starts a process copying from to to, keeping no other descriptor open.
static pid_t start_copy(int from, int to, struct copy *c) {
  pid_t self = getpid();
  sigset_t term, old;
  sigemptyset(&term);
  sigaddset(&term, SIGTERM);
  sigprocmask(SIG_BLOCK, &term, &old);
  pid_t pid = fork();
  if (pid < 0) fail("fork");
  if (pid > 0) {
    sigprocmask(SIG_SETMASK, &old, NULL);
    return pid;
  }
  die_with(self);
  signal(SIGTERM, SIG_DFL);
  int a = fcntl(from, F_DUPFD, 100), b = fcntl(to, F_DUPFD, 100);
  if (a < 0 || b < 0) fail("dup");
  for (int fd = 0; fd < 100; fd++) close(fd);
  copy_all(a, b, c);
  _exit(0);
}

static int same_file(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

int main(int argc, char **argv) {
  if (argc < 4 || (strcmp(argv[2], "pty") != 0 && strcmp(argv[2], "nopty") != 0)) {
    fprintf(stderr, "usage: outer-session <launcher pid> <pty|nopty> <program> [args...]\n");
    return 125;
  }
  die_with((pid_t)atoi(argv[1]));
  // Without kernel keyrings (ENOSYS) there is nothing to leave.
  if (syscall(SYS_keyctl, KEYCTL_JOIN_SESSION_KEYRING, NULL) < 0 && errno != ENOSYS) fail("cannot join a new session keyring");

  // The keys go to the command: inner-session gives it the foreground. Until
  // then this group has it, and Ctrl-C ends the program (its signals are the
  // defaults), and this process with it.
  const int ignored[] = {SIGTTOU, SIGTTIN, SIGTSTP, SIGINT, SIGQUIT};
  const size_t n_ignored = sizeof ignored / sizeof ignored[0];
  for (size_t i = 0; i < n_ignored; i++) signal(ignored[i], SIG_IGN);
  if (strcmp(argv[2], "pty") == 0 && ioctl(STDIN_FILENO, TIOCSCTTY, 0) < 0) fail("cannot make the pty the controlling terminal");

  // The files, and the pipes the program gets instead.
  told = mmap(NULL, 3 * sizeof *told, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (told == MAP_FAILED) fail("mmap");
  off_t input_start = -1;
  struct stat st[3];
  int given[3] = {-1, -1, -1};
  int end[3] = {-1, -1, -1};
  pid_t copies[3] = {-1, -1, -1};
  for (int fd = 0; fd < 3; fd++) {
    if (!is_file(fd, &st[fd])) continue;
    // stdout and stderr in one file share the pipe, so that the order stays.
    if (fd == 2 && given[1] >= 0 && same_file(&st[1], &st[2])) {
      given[2] = -2;
      continue;
    }
    int p[2];
    if (pipe2(p, O_CLOEXEC) < 0) fail("pipe");
    given[fd] = fcntl(fd, F_DUPFD_CLOEXEC, 10);
    if (given[fd] < 0) fail("dup");
    end[fd] = fcntl(p[fd == 0 ? 0 : 1], F_DUPFD_CLOEXEC, 10);
    int other = fcntl(p[fd == 0 ? 1 : 0], F_DUPFD_CLOEXEC, 10);
    if (end[fd] < 0 || other < 0) fail("dup");
    close(p[0]);
    close(p[1]);
    if (fd == 0) {
      input_start = lseek(given[0], 0, SEEK_CUR);
      // For copy_all. The other end of the pipe is not changed by it.
      if (fcntl(other, F_SETFL, O_WRONLY | O_NONBLOCK) < 0) fail("O_NONBLOCK");
    }
    copies[fd] = fd == 0 ? start_copy(given[fd], other, &told[fd]) : start_copy(other, given[fd], &told[fd]);
    close(other);
  }

  // What bubblewrap leaves behind becomes this process's child (see below).
  if (prctl(PR_SET_CHILD_SUBREAPER, 1) < 0) fail("PR_SET_CHILD_SUBREAPER");
  pid_t self = getpid();
  pid_t child = fork();
  if (child < 0) fail("fork");
  if (child == 0) {
    die_with(self);
    for (int fd = 0; fd < 3; fd++) {
      int to = given[fd] == -2 ? end[1] : end[fd];
      if (to >= 0 && dup2(to, fd) < 0) fail("dup2");
    }
    for (size_t i = 0; i < n_ignored; i++) signal(ignored[i], SIG_DFL);
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    execv(argv[3], argv + 3);
    fprintf(stderr, "sandbox: cannot run %s: %s\n", argv[3], strerror(errno));
    _exit(127);
  }
  close(3);
  close(4);
  close(5);
  // The read end of the input stays open, to see what the program left in it.
  for (int fd = 1; fd < 3; fd++) {
    if (end[fd] >= 0) close(end[fd]);
  }

  int status;
  while (waitpid(child, &status, 0) < 0) {
    if (errno != EINTR) fail("waitpid");
  }
  // The rest of the input is not wanted. Then wait for every child: the
  // first process of the sandbox, which ends after all others in it have
  // ended, and the copies, which end when all the output is in the files.
  if (copies[0] > 0) kill(copies[0], SIGTERM);
  while (wait(NULL) > 0 || errno == EINTR) {}

  // Not when the output goes to the file of the input: it moved the offset too.
  int left;
  int shared = copies[0] > 0 && ((given[1] >= 0 && same_file(&st[0], &st[1])) || (given[2] >= 0 && same_file(&st[0], &st[2])));
  if (input_start >= 0 && !shared && ioctl(end[0], FIONREAD, &left) == 0) lseek(given[0], input_start + told[0].written - left, SEEK_SET);

  int code = WIFSIGNALED(status) ? 128 + WTERMSIG(status) : WEXITSTATUS(status);
  signal(SIGPIPE, SIG_IGN);
  for (int fd = 0; fd < 3; fd++) {
    if (copies[fd] < 0 || told[fd].error == 0) continue;
    // EPIPE of the input: the program closed it.
    if (fd == 0 && told[fd].error == EPIPE) continue;
    fprintf(stderr, "sandbox: %s the redirected file: %s\n", fd == 0 ? "reading" : "writing", strerror(told[fd].error));
    if (code == 0) code = 1;
  }
  return code;
}
