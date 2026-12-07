// Executable of the macOS rehearsal lab's stub app. It is never a Jones Code
// build: the lab compiles it into a tiny ad hoc signed bundle with its own
// bundle identifier and runs it only from the lab's private scratch root.
//
// Roles mirror what the native helper observes in a real Desktop install:
//   (default)  Desktop main: writes WAL rows to the state database, keeps the
//              connection open, starts a same-executable backend and an
//              optional bundle helper.
//   --backend  Same-executable child of main.
//   --helper   Other bundle executable holding a writable descriptor in the
//              profile directory. It outlives main by JONES_STUB_HELPER_LINGER_MS
//              (negative: until signaled), as exiting Electron helpers do.
//
// Every process this stub starts is recorded by its spawn PID in
// JONES_STUB_PIDS, so the lab signals only processes it can attribute.
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <signal.h>
#include <spawn.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static const char *required(const char *name) {
  const char *value = getenv(name);
  if (value == NULL || value[0] != '/') {
    fprintf(stderr, "stub: %s must be an absolute path\n", name);
    exit(64);
  }
  return value;
}

static void mark(const char *suffix, pid_t pid) {
  char path[PROC_PIDPATHINFO_MAXSIZE];
  snprintf(path, sizeof path, "%s/%d.%s", required("JONES_STUB_PIDS"), (int)pid, suffix);
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0600);
  if (fd < 0) {
    perror("stub: pid record");
    exit(70);
  }
  fsync(fd);
  close(fd);
}

static pid_t spawn(const char *path, const char *role, char **environment) {
  char *argv[] = {(char *)path, (char *)role, NULL};
  pid_t pid = 0;
  int error = posix_spawn(&pid, path, NULL, NULL, argv, environment);
  if (error != 0) {
    fprintf(stderr, "stub: spawn %s: %s\n", path, strerror(error));
    exit(71);
  }
  return pid;
}

static void sleep_ms(long milliseconds) {
  struct timespec delay = {milliseconds / 1000, (milliseconds % 1000) * 1000000L};
  while (nanosleep(&delay, &delay) != 0 && errno == EINTR) {
  }
}

static int helper(void) {
  char path[PROC_PIDPATHINFO_MAXSIZE];
  snprintf(path, sizeof path, "%s/helper-writer.lock", required("T3CODE_DESKTOP_USER_DATA_DIR"));
  int fd = open(path, O_RDWR | O_CREAT, 0600);
  if (fd < 0 || write(fd, "held\n", 5) != 5) {
    perror("stub: helper descriptor");
    return 72;
  }
  const char *watched = getenv("JONES_STUB_WATCH_PID");
  pid_t watch = watched == NULL ? getppid() : (pid_t)atoi(watched);
  long linger = atol(getenv("JONES_STUB_HELPER_LINGER_MS") ? getenv("JONES_STUB_HELPER_LINGER_MS") : "0");
  mark("ready", getpid());
  // kill(pid, 0) also succeeds for an unreaped zombie; launchd reaps orphans promptly.
  while (watch > 1 && kill(watch, 0) == 0) sleep_ms(20);
  if (linger < 0)
    for (;;) pause();
  sleep_ms(linger);
  close(fd);
  return 0;
}

static void terminate(int signal_number) {
  (void)signal_number;
  // Exit without closing SQLite: uncheckpointed WAL frames stay on disk, as after a hard stop.
  _exit(0);
}

static int desktop_main(void) {
  char self[PROC_PIDPATHINFO_MAXSIZE];
  if (proc_pidpath(getpid(), self, sizeof self) <= 0) return 73;
  char *slash = strrchr(self, '/');
  if (slash == NULL) return 73;
  char helper_path[PROC_PIDPATHINFO_MAXSIZE];
  *slash = '\0';
  snprintf(helper_path, sizeof helper_path, "%s/../Helpers/Jones Rehearsal Helper", self);
  *slash = '/';

  const char *mode = getenv("JONES_STUB_HELPER") ? getenv("JONES_STUB_HELPER") : "none";
  char watch[64];
  snprintf(watch, sizeof watch, "JONES_STUB_WATCH_PID=%d", (int)getpid());
  if (putenv(watch) != 0) return 74;
  if (strcmp(mode, "detached") == 0) {
    // A grandchild reparented to launchd: no kernel lineage from main remains.
    pid_t middle = fork();
    if (middle < 0) return 75;
    if (middle == 0) {
      setsid();
      mark("helper", spawn(helper_path, "--helper", environ));
      _exit(0);
    }
    int status = 0;
    while (waitpid(middle, &status, 0) < 0 && errno == EINTR) {
    }
  }
  signal(SIGCHLD, SIG_IGN);
  signal(SIGTERM, terminate);
  mark("backend", spawn(self, "--backend", environ));
  if (strcmp(mode, "child") == 0) mark("helper", spawn(helper_path, "--helper", environ));

  char database[PROC_PIDPATHINFO_MAXSIZE];
  snprintf(database, sizeof database, "%s/userdata/state.sqlite", required("T3CODE_HOME"));
  sqlite3 *db = NULL;
  if (sqlite3_open_v2(database, &db, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) {
    fprintf(stderr, "stub: open %s: %s\n", database, sqlite3_errmsg(db));
    return 76;
  }
  sqlite3_busy_timeout(db, 5000);
  const char *rows = getenv("JONES_STUB_DB_ROWS");
  int count = rows == NULL ? 16 : atoi(rows);
  char sql[512];
  snprintf(sql, sizeof sql,
           "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;"
           "CREATE TABLE IF NOT EXISTS lab_events (id INTEGER PRIMARY KEY, role TEXT NOT NULL,"
           " pid INTEGER NOT NULL, executable TEXT NOT NULL, payload BLOB NOT NULL);");
  if (sqlite3_exec(db, sql, NULL, NULL, NULL) != SQLITE_OK) return 77;
  sqlite3_stmt *insert = NULL;
  if (sqlite3_prepare_v2(db,
                         "INSERT INTO lab_events (role, pid, executable, payload)"
                         " VALUES ('main', ?1, ?2, randomblob(4096))",
                         -1, &insert, NULL) != SQLITE_OK)
    return 78;
  for (int index = 0; index < count; index++) {
    sqlite3_bind_int(insert, 1, (int)getpid());
    sqlite3_bind_text(insert, 2, self, -1, SQLITE_STATIC);
    if (sqlite3_step(insert) != SQLITE_DONE) return 79;
    sqlite3_reset(insert);
  }
  sqlite3_finalize(insert);
  mark("ready", getpid());
  for (;;) pause();
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "--backend") == 0) {
    for (;;) pause();
  }
  if (argc > 1 && strcmp(argv[1], "--helper") == 0) return helper();
  return desktop_main();
}
