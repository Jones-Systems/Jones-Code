// The managed binary may be the only runtime installed. Use POSIX awk before
// selecting it, and parse one complete object so nested update.qualified.binding
// metadata cannot select an executable or masquerade as a handoff wrapper.
const READ_ACTIVE_VERSION = String.raw`LC_ALL=C awk '
function advance(    status) {
  while (line ~ /^[ \t\r]*$/) {
    status = getline line
    if (status < 0) exit 1
    if (!status) { token = ""; return }
  }
  sub(/^[ \t\r]+/, "", line)
  if (line ~ /^"/) {
    if (!match(line, /^"([^"\\[:cntrl:]]|\\(["\\\/bfnrt]|u[[:xdigit:]][[:xdigit:]][[:xdigit:]][[:xdigit:]]))*"/)) exit 1
  } else if (!match(line, /^([][{}:,]|true|false|null|-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?)/)) exit 1
  token = substr(line, 1, RLENGTH)
  line = substr(line, RLENGTH + 1)
}

function member(depth,    key) {
  if (token !~ /^"/) exit 1
  key = token
  advance()
  if (token != ":") exit 1
  advance()
  if (depth != 0) return
  # Launcher keys are literal. Escapes could hide a schema or duplicate.
  if (key ~ /\\/) exit 1
  if (key == "\"schema\"") exit 10
  if (key == "\"activeVersion\"") {
    if (found++) exit 11
    if (token !~ /^"/) exit 1
    version = substr(token, 2, length(token) - 2)
  }
}

function value(depth,    end) {
  if (depth > 64) exit 1
  if (token == "{" || token == "[") {
    end = token == "{" ? "}" : "]"
    advance()
    if (token != end) {
      while (1) {
        if (end == "}") member(depth)
        value(depth + 1)
        if (token == end) break
        if (token != ",") exit 1
        advance()
      }
    }
  } else if (token == "" || token ~ /^[]}:,]$/) exit 1
  advance()
}

BEGIN {
  advance()
  if (token != "{") exit 1
  value(0)
  if (token != "" || !found) exit 1
  print version
}
'`;

// Attachment must not choose the desktop's artifact version or take over the
// host service. Read only the launcher's active version and ready sentinel.
// `T3CODE_HOME` wins; otherwise state in both `~/.t3` and `~/.jones-code` is refused.
const RESOLVE_HOST_RUNTIME = `set -eu
jones_setup_required() {
  printf 'Set up Jones Code on this host with its managed service before connecting: %s.\\n' "$1" >&2
  exit 1
}
if [ -n "\${T3CODE_HOME:-}" ]; then
  JONES_BASE_DIR="$T3CODE_HOME"
else
  JONES_BASE_DIR=""
  for JONES_CANDIDATE in "$HOME/.t3" "$HOME/.jones-code"; do
    if [ -r "$JONES_CANDIDATE/runtime/service-state.json" ]; then
      [ -z "$JONES_BASE_DIR" ] || jones_setup_required 'service state exists in both ~/.t3 and ~/.jones-code; set T3CODE_HOME to the one to use'
      JONES_BASE_DIR="$JONES_CANDIDATE"
    fi
  done
  [ -n "$JONES_BASE_DIR" ] || JONES_BASE_DIR="$HOME/.t3"
fi
JONES_STATE="$JONES_BASE_DIR/runtime/service-state.json"
[ -r "$JONES_STATE" ] || jones_setup_required 'service state is missing'
# Some awk implementations stop at NUL. Make it and any read failure invalid JSON.
JONES_VERSION=$(
  { LC_ALL=C tr '\\000' '\\001' < "$JONES_STATE" || printf '\\001'; } | ${READ_ACTIVE_VERSION}
) || {
  case "$?" in
    10) jones_setup_required 'unsupported service state schema' ;;
    11) jones_setup_required 'active runtime version is ambiguous' ;;
    *) jones_setup_required 'active runtime version is invalid' ;;
  esac
}
# Accept a single path-safe exact version, never a desktop version or alias.
printf '%s\\n' "$JONES_VERSION" | LC_ALL=C grep -Eq '^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?(\\+[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$' || jones_setup_required 'active runtime version is invalid'
JONES_RUNTIME_DIR="$JONES_BASE_DIR/runtime/versions/$JONES_VERSION"
JONES_RUNTIME="$JONES_RUNTIME_DIR/t3"
[ -x "$JONES_RUNTIME" ] || jones_setup_required 'active executable is missing'
[ "$(cat "$JONES_RUNTIME_DIR/.install-complete" 2>/dev/null)" = "$JONES_VERSION" ] || jones_setup_required 'active runtime is incomplete'
`;

// A running service can be briefly unreachable while it restarts, for example
// after an update. The caller's own launch timeout (90 s) bounds the total.
const DEFAULT_ATTACH_ATTEMPTS = 6;
const DEFAULT_ATTACH_RETRY_DELAY_SECONDS = 2;
// Each attempt waits this long for the server's health probe.
const ATTACH_READY_WAIT_MS = 3000;
const ATTACH_READY_PROBE_MS = 1000;

export function buildHostRuntimeRunnerScript(): string {
  return `#!/bin/sh\n${RESOLVE_HOST_RUNTIME}\nexec "$JONES_RUNTIME" "$@"\n`;
}

export interface HostRuntimeAttachOptions {
  /** Total attempts to find a running, ready server before reporting it unavailable. */
  readonly attempts?: number;
  /** Whole seconds to pause between attempts. */
  readonly retryDelaySeconds?: number;
}

function wholeNumber(value: number | undefined, fallback: number, minimum: number): number {
  return value !== undefined && Number.isInteger(value) && value >= minimum ? value : fallback;
}

export function buildHostRuntimeAttachScript(options: HostRuntimeAttachOptions = {}): string {
  const attempts = wholeNumber(options.attempts, DEFAULT_ATTACH_ATTEMPTS, 1);
  const delay = wholeNumber(options.retryDelaySeconds, DEFAULT_ATTACH_RETRY_DELAY_SECONDS, 0);
  // Missing or invalid service state, or an unforwardable host, needs setup.
  // The service is installed by the probe, so an absent, unready or unusable
  // server endpoint is retried, then reported as not ready: it may be
  // restarting, so the user must not be told to set it up again.
  return `${RESOLVE_HOST_RUNTIME}
jones_not_ready() {
  printf 'Jones Code on this host is not ready yet; it may still be restarting after an update. Try again shortly: %s.\\n' "$1" >&2
  exit 1
}
jones_probe_server() {
  JONES_INFO=$("$JONES_RUNTIME" __ssh-helper runtime-port "$JONES_BASE_DIR/userdata/server-runtime.json") || { JONES_REASON='managed server is not running'; return 1; }
  JONES_PID="\${JONES_INFO%% *}"
  JONES_PORT="\${JONES_INFO#* }"
  [ "$JONES_PORT" != "$JONES_INFO" ] || { JONES_REASON='managed server port is missing'; return 1; }
  JONES_HOST="127.0.0.1"
  case "$JONES_PORT" in
    *" "*)
      JONES_HOST="\${JONES_PORT#* }"
      JONES_PORT="\${JONES_PORT%% *}"
      ;;
  esac
  case "$JONES_PID" in ''|*[!0-9]*) JONES_REASON='managed server PID is invalid'; return 1 ;; esac
  case "$JONES_PORT" in ''|0*|*[!0-9]*) JONES_REASON='managed server port is invalid'; return 1 ;; esac
  [ "$JONES_PID" -gt 0 ] && [ "$JONES_PORT" -le 65535 ] || { JONES_REASON='managed server endpoint is invalid'; return 1; }
  # Keep the legacy three-argument call for IPv4, the default on both sides.
  set -- "$JONES_PORT" ${ATTACH_READY_WAIT_MS} ${ATTACH_READY_PROBE_MS}
  case "$JONES_HOST" in
    127.0.0.1) JONES_HOST_FIELD='' ;;
    ::1)
      set -- "$@" "$JONES_HOST"
      JONES_HOST_FIELD='"remoteHost":"::1",'
      ;;
    *) jones_setup_required 'managed server host is invalid' ;;
  esac
  "$JONES_RUNTIME" __ssh-helper wait-ready "$@" || { JONES_REASON='managed server is not ready; inspect it on the host if this persists'; return 1; }
}
JONES_ATTEMPT=0
JONES_REASON=''
until jones_probe_server; do
  JONES_ATTEMPT=$((JONES_ATTEMPT + 1))
  [ "$JONES_ATTEMPT" -lt ${attempts} ] || jones_not_ready "$JONES_REASON"
  sleep ${delay}
done
printf '{"remotePort":%s,%s"serverKind":"external"}\\n' "$JONES_PORT" "$JONES_HOST_FIELD"
`;
}

export function buildHostRuntimePairingScript(): string {
  return `${RESOLVE_HOST_RUNTIME}\nexec "$JONES_RUNTIME" auth pairing create --base-dir "$JONES_BASE_DIR" --json\n`;
}
