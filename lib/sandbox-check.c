// The helper of sbx-ps (outside the sandbox). sbx-approve compiles it into
// libexec/sandbox-check of the installed copy.
//
//   sandbox-check <path>...   reads pids from stdin, one per line, and prints
//                             "<pid> <r>..." for each pid in a sandbox, where
//                             <r> is 0 if the pid may read <path>
//                             (file-read-data) and 1 if not. A pid that cannot
//                             be checked but still runs is printed as "<pid> ?".
//   sandbox-check --self      exits 0 if this process is in a sandbox, 1 if not.
//
// sandbox_check(3) is not in the public headers; it is in libsystem_sandbox.
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int sandbox_check(pid_t pid, const char *operation, int type, ...);
extern const int SANDBOX_CHECK_NO_REPORT;
#define SANDBOX_FILTER_NONE 0
#define SANDBOX_FILTER_PATH 1

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--self") == 0) {
    return sandbox_check(getpid(), NULL, SANDBOX_FILTER_NONE) == 1 ? 0 : 1;
  }
  for (int i = 1; i < argc; i++) {
    if (argv[i][0] != '/') {
      fprintf(stderr, "sandbox-check: not an absolute path: %s\n", argv[i]);
      return 2;
    }
  }
  int *results = calloc(argc, sizeof(int));
  if (results == NULL) return 2;
  char line[64];
  while (fgets(line, sizeof line, stdin) != NULL) {
    char *end;
    long pid = strtol(line, &end, 10);
    if (end == line || pid <= 0 || (*end != '\n' && *end != '\0')) {
      fprintf(stderr, "sandbox-check: bad pid: %s", line);
      return 2;
    }
    int sandboxed = sandbox_check((pid_t)pid, NULL, SANDBOX_FILTER_NONE);
    int ok = sandboxed == 0 || sandboxed == 1;
    for (int i = 1; ok && sandboxed == 1 && i < argc; i++) {
      results[i] = sandbox_check((pid_t)pid, "file-read-data", SANDBOX_FILTER_PATH | SANDBOX_CHECK_NO_REPORT, argv[i]);
      ok = results[i] == 0 || results[i] == 1;
    }
    // sandbox_check answers 1 for a pid that does not exist: skip the pids
    // gone (ESRCH) by the end of the checks.
    if (kill((pid_t)pid, 0) == -1 && errno == ESRCH) continue;
    if (!ok) {
      printf("%ld ?\n", pid);
      continue;
    }
    if (sandboxed == 0) continue;
    printf("%ld", pid);
    for (int i = 1; i < argc; i++) printf(" %d", results[i]);
    printf("\n");
  }
  if (ferror(stdin) || fflush(stdout) != 0) return 2;
  return 0;
}
