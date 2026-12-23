/**
 * Proves which process a helper record names, because the PID and port in it outlive the helper.
 * After a crash or a reboot either can belong to another program, including another server's hub
 * or daemon from the same install. The SSH host runs this beside its `run` helper and node:fs.
 */
export const remoteRecordedProcessSource = String.raw`
// A PID that was reused belongs to a process that started after its record was last written.
const startedAfterRecord = (startTime, file) => {
  const started = Date.parse(startTime + ' UTC');
  // The slack covers whole-second start times and small clock corrections.
  return Number.isFinite(started) && started > fs.statSync(file).mtimeMs + 5000;
};
const processTimeEnv = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
// The live command line of the process a record names, or null once that process is gone.
const recordedCommand = (pid, file) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const result = run('ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], { env: processTimeEnv });
  const output = (result.stdout || '').trim();
  if (result.error || (result.status !== 0 && result.status !== 1) || (result.status === 1 && (output || result.stderr))) throw Error('Cannot inspect the process recorded in ' + file + '.');
  if (!output) return null;
  const match = /^(\w{3} +\w{3} +\d+ +[\d:]+ +\d{4}) +(.*)$/.exec(output);
  if (!match) throw Error('Cannot read the process recorded in ' + file + '.');
  return startedAfterRecord(match[1], file) ? null : match[2];
};
const isRecordedHub = (hub, file) => {
  const command = hub ? recordedCommand(hub.pid, file) : null;
  return command !== null && (command + ' ').includes(' ' + hub.entryPath + ' --port ' + hub.port + ' ');
};
// The daemon runs from the package that holds its CLI entry, under its real path.
const isAgentDaemon = (command, entryPath) => {
  const packageRoot = path.dirname(path.dirname(entryPath));
  let realRoot = packageRoot;
  try { realRoot = fs.realpathSync(packageRoot); } catch {}
  return [packageRoot, realRoot].some(root => command.includes(root + path.sep));
};
`;
