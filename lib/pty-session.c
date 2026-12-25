// The session leader of the pty in pty mode (outside the sandbox).
//
//   pty-session <program> [args...]
//
// stdin, stdout and stderr are the pty; fd 4 is a pipe to the launcher. fd 3
// (the socket to the cleanup process, see reaper.mjs) is passed on to the
// program as it is, and closed in this process: the launcher sees the socket
// close when the cleanup process ends.
//
// The launcher starts this as the leader of a new session. It makes the pty
// its controlling terminal and runs the program as its child in a process
// group of its own, the foreground group of the pty. The program's group then
// has a parent in the same session (this process): it is not orphaned, so
// Ctrl-Z (SIGTSTP) can stop it. The kernel ignores stop signals sent to an
// orphaned group, which the program's group would be if it led the session.
// Only this process puts the child in its group and gives it the foreground;
// the child waits for it on a pipe before it runs the program.
//
// It tells the launcher on fd 4, one line each:
//   pid <pid>       the program started (its pid is its process group)
//   stop <signal>   the program stopped
//   cont            the program continued (macOS does not always tell it:
//                   a waiting parent is not woken by a continue)
// and ends with the program's exit code, or 128 + the signal that ended it.
// It never reads or writes the pty, and reads nothing from the program.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <unistd.h>

#define REAPER 3
#define EVENTS 4

static void report(const char *line) {
  // The launcher may be gone: the line is lost, and nothing else changes.
  ssize_t n = write(EVENTS, line, strlen(line));
  (void)n;
}

static void fail(const char *what) {
  fprintf(stderr, "pty-session: %s: %s\n", what, strerror(errno));
  exit(125);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: pty-session <program> [args...]\n");
    return 125;
  }
  // Job control signals never stop this process. SIGINT and SIGQUIT are
  // ignored until the program has the foreground: until then this process's
  // group is the foreground group, and a key would end it.
  const int ignored[] = {SIGTTOU, SIGTTIN, SIGTSTP, SIGINT, SIGQUIT};
  const size_t n_ignored = sizeof ignored / sizeof ignored[0];
  for (size_t i = 0; i < n_ignored; i++) signal(ignored[i], SIG_IGN);

  // A new session has no controlling terminal until it takes one.
  if (ioctl(STDIN_FILENO, TIOCSCTTY, 0) < 0) fail("cannot make the pty the controlling terminal");

  // The child runs the program once it reads a byte from this pipe, sent
  // when its group has the foreground. It never sets its group itself: when
  // it did, as a shell does, macOS at times failed this process's setpgid of
  // the child with EPERM while both set it. End of file instead of the byte:
  // this process ended (it failed) first, and the program must not run.
  int go[2];
  if (pipe(go) < 0) fail("pipe");
  if (fcntl(go[0], F_SETFD, FD_CLOEXEC) < 0 || fcntl(go[1], F_SETFD, FD_CLOEXEC) < 0) fail("fcntl");

  pid_t child = fork();
  if (child < 0) fail("fork");
#ifdef PTY_SESSION_TEST_DELAY_US
  // Tests only: the child waits for the parent, however late it is.
  if (child > 0) usleep(PTY_SESSION_TEST_DELAY_US);
#endif
  if (child == 0) {
    close(go[1]);
    char c;
    ssize_t r;
    do r = read(go[0], &c, 1);
    while (r < 0 && errno == EINTR);
    // The parent has told why it failed.
    if (r != 1) _exit(125);
    close(go[0]);
    close(EVENTS);
    for (size_t i = 0; i < n_ignored; i++) signal(ignored[i], SIG_DFL);
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    execv(argv[1], argv + 1);
    fprintf(stderr, "pty-session: cannot run %s: %s\n", argv[1], strerror(errno));
    _exit(127);
  }
  close(go[0]);
  close(REAPER);
#ifdef PTY_SESSION_TEST_FAIL_BEFORE_GO
  // Tests only: fail before the program may run.
  fprintf(stderr, "pty-session: failing before the program starts (test)\n");
  exit(125);
#endif
  char line[64];
  if (setpgid(child, child) < 0) {
    // ESRCH: the child was ended (by a signal from outside) before it had a
    // group of its own. The program never ran, and there is no group to give
    // the pty or to tell the launcher: only how the child ended is passed on.
    if (errno != ESRCH) fail("setpgid");
    close(go[1]);
  } else {
    // A child ended since setpgid keeps its group as a zombie: tcsetpgrp
    // still works, and the byte is lost (EPIPE, SIGPIPE ignored for it).
    if (tcsetpgrp(STDIN_FILENO, child) < 0) fail("cannot give the pty to the program");
    // The program has the foreground: keys no longer reach this process.
    signal(SIGINT, SIG_DFL);
    signal(SIGQUIT, SIG_DFL);
    void (*pipe_action)(int) = signal(SIGPIPE, SIG_IGN);
    if (write(go[1], "g", 1) < 0 && errno != EPIPE) fail("cannot tell the program to start");
    signal(SIGPIPE, pipe_action);
    close(go[1]);

    snprintf(line, sizeof line, "pid %d\n", (int)child);
    report(line);
  }

  for (;;) {
    int status;
    pid_t r = waitpid(child, &status, WUNTRACED | WCONTINUED);
    if (r < 0) {
      if (errno == EINTR) continue;
      fail("waitpid");
    }
    if (WIFSTOPPED(status)) {
      snprintf(line, sizeof line, "stop %d\n", WSTOPSIG(status));
      report(line);
    } else if (WIFCONTINUED(status)) {
      report("cont\n");
    } else if (WIFEXITED(status)) {
      return WEXITSTATUS(status);
    } else if (WIFSIGNALED(status)) {
      // The code the launcher gives for a signal. Not raised again here: a
      // signal such as SIGQUIT would make a crash report of this process.
      return 128 + WTERMSIG(status);
    }
  }
}
