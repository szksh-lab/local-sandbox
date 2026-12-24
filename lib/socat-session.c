// Linux: starts socat for srt (its socatPath), outside the sandbox as the
// bridge to the proxy and inside as the relay to the bridge.
//
//   socat-session [args...]
//
// It leaves the process group and the session of the launcher, or Ctrl-C and
// the hang-up of the terminal would end the bridge while the command goes on,
// and ends when its parent does: a killed launcher would leave it behind.
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

#define SOCAT "/usr/bin/socat"

int main(int argc, char **argv) {
  (void)argc;
  // Inside the sandbox: the sockets to the launcher (see inner-session.c).
  close(3);
  close(4);
  pid_t parent = getppid();
  // Fails for the leader of a process group, which leaves nothing to do.
  setsid();
  if (prctl(PR_SET_PDEATHSIG, SIGTERM) < 0 || getppid() != parent) return 125;
  argv[0] = SOCAT;
  execv(SOCAT, argv);
  fprintf(stderr, "sandbox: cannot run %s: %s\n", SOCAT, strerror(errno));
  return 127;
}
