/**
 * The Jones SSH host runtime script (packages/ssh/src/jones/hostRuntime.ts,
 * `jones_setup_required`) prefixes every answer that only setting up the host
 * can resolve with this text. A host that is restarting answers "not ready
 * yet" instead, which stays retryable.
 */
const SETUP_REQUIRED_PREFIX =
  "Set up Jones Code on this host with its managed service before connecting";

/**
 * True when an SSH preparation failure says the host needs setup. Retrying it
 * cannot succeed until someone changes the host, so the connection should be
 * blocked on configuration rather than retried as a transient failure.
 */
export function isSshHostSetupRequired(message: string): boolean {
  return message.includes(SETUP_REQUIRED_PREFIX);
}
