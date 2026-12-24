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
//
// It tells the launcher on fd 4, one line each:
//   pid <pid>       the program started (its pid is its process group)
//   stop <signal>   the program stopped
//   cont            the program continued (macOS does not always tell it:
//                   a waiting parent is not woken by a continue)
// and ends with the program's exit code, or 128 + the signal that ended it.
// It never reads or writes the pty, and reads nothing from the program.
#include <errno.h>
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

  pid_t child = fork();
  if (child < 0) fail("fork");
#ifdef PTY_SESSION_TEST_DELAY_US
  // Tests only: let the program run (and end) before the parent goes on.
  if (child > 0) usleep(PTY_SESSION_TEST_DELAY_US);
#endif
  if (child == 0) {
    // The parent does the same: whichever runs first, the group exists and
    // has the foreground before the program runs.
    setpgid(0, 0);
    tcsetpgrp(STDIN_FILENO, getpid());
    close(EVENTS);
    for (size_t i = 0; i < n_ignored; i++) signal(ignored[i], SIG_DFL);
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    execv(argv[1], argv + 1);
    fprintf(stderr, "pty-session: cannot run %s: %s\n", argv[1], strerror(errno));
    _exit(127);
  }
  close(REAPER);
  // EACCES: the child has exec'd (it did setpgid itself). ESRCH: it has
  // already ended (a zombie keeps its group, and tcsetpgrp still works).
  if (setpgid(child, child) < 0 && errno != EACCES && errno != ESRCH) fail("setpgid");
  if (tcsetpgrp(STDIN_FILENO, child) < 0) fail("cannot give the pty to the program");
  // The program has the foreground: keys no longer reach this process.
  signal(SIGINT, SIG_DFL);
  signal(SIGQUIT, SIG_DFL);

  char line[64];
  snprintf(line, sizeof line, "pid %d\n", (int)child);
  report(line);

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
