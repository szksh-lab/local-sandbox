# The cleanup process (inside the sandbox). inner.sh starts it before the
# command; when the launcher says so (or goes away), it ends every other
# process of this sandbox, including the ones that left the command's session
# or process group.
#
#   perl reaper.pl <launcher pid> <marker file>
#
# fd 3 is a socket to the launcher. It writes "ready <pid>" (or "refused"),
# reads one line, and answers "done <rounds>" or "failed <rounds>".
#
# kill(-1, sig) reaches only the processes of the same sandbox (Seatbelt allows
# signals only within it). It is the raw syscall with posix=0, which skips the
# caller: libc's kill(-1) (posix=1) reaches the caller too.

# Before anything else, so that a signal of the terminal does not end it while
# it starts.
BEGIN {
  $SIG{$_} = 'IGNORE' for qw(INT TERM HUP QUIT PIPE TSTP TTIN TTOU USR1 USR2 ALRM);
}

use strict;
use POSIX ();
use Time::HiRes ();

my $SYS_KILL = 37;
my $PID_MAX = 99999;
my $LIMIT = 3;

my ($launcher, $marker) = @ARGV;
open(my $ctl, '+<&=', 3) or exit 0;

sub say_ctl { syswrite($ctl, "$_[0]\n") }

# Only in a sandbox of local-sandbox that cannot signal outside: the launcher
# is alive, does not take signal 0 from here, and the marker the profile hides
# cannot be read.
sub in_sandbox {
  return 0 unless defined $launcher && $launcher =~ /\A[0-9]+\z/ && $launcher >= 2 && $launcher <= $PID_MAX;
  return 0 unless getpgrp($launcher + 0) >= 0;
  return 0 unless syscall($SYS_KILL, $launcher + 0, 0, 0) == -1 && $! + 0 == POSIX::EPERM();
  return 0 unless defined $marker && $marker =~ m{\A/};
  return 0 if open(my $f, '<', $marker);
  return $! + 0 == POSIX::EPERM();
}

# Live processes of this sandbox other than this one: signal 0 reaches only
# them (EPERM outside), and getpgid fails for zombies, which signal 0 still
# reaches.
sub live {
  my $n = 0;
  for my $p (2 .. $PID_MAX) {
    next if $p == $$;
    $n++ if syscall($SYS_KILL, $p, 0, 0) == 0 && getpgrp($p) >= 0;
  }
  return $n;
}

# Double fork: inner.sh waits for the parent, which ends once the child is
# ready, so the child is neither a child of the command nor in its session.
pipe(my $r, my $w) or exit 0;
my $pid = fork;
exit 0 unless defined $pid;
if ($pid) {
  close $w;
  sysread($r, my $b, 1); # a byte, or EOF if the child ended first
  exit 0;
}
close $r;
POSIX::setsid();
my $ok = in_sandbox();
say_ctl($ok ? "ready $$" : 'refused');
syswrite($w, 'x');
close $w;
exit 0 unless $ok;

# "kill", or EOF when the launcher is gone: end them either way.
my $line = '';
while (sysread($ctl, my $c, 1)) {
  last if $c eq "\n";
  $line .= $c if length($line) < 64;
}

my $t0 = Time::HiRes::time();
my ($rounds, $zeros) = (0, 0);
for (;;) {
  syscall($SYS_KILL, -1, 9, 0);
  $rounds++;
  # Twice in a row, for a process that keeps changing its pid.
  if (live() == 0) {
    if (++$zeros >= 2) {
      say_ctl("done $rounds");
      last;
    }
  } else {
    $zeros = 0;
  }
  if (Time::HiRes::time() - $t0 > $LIMIT) {
    say_ctl("failed $rounds");
    last;
  }
  Time::HiRes::sleep(0.005);
}
exit 0;
