import type { DeviceHostId, DeviceSession } from "@t3tools/contracts/device";

/** One `DeviceService.open`, provisional until its caller's setup commits or fails. */
export interface OpenAttempt {
  status: "pending" | "committed" | "failed";
  /** The session exactly as published; identity tells it from a later reopen. */
  session?: DeviceSession;
  /** The same thread's session this one replaced, restored if this attempt fails. */
  predecessor?: DeviceSession | undefined;
  /** The device this attempt allocated on a host that leases them. */
  allocated?: { readonly hostId: DeviceHostId; readonly deviceId: string };
}

export interface OpenRollback {
  /** The failed session, while it is still registered. */
  readonly retire?: DeviceSession | undefined;
  /** Takes the failed session's place. */
  readonly restore?: DeviceSession | undefined;
  /** A leased device that no surviving open or viewer owns. */
  readonly endLease?: { readonly hostId: DeviceHostId; readonly deviceId: string } | undefined;
}

interface ProvisionalLease {
  readonly allocator: OpenAttempt;
}

const leaseKey = (device: { readonly hostId: DeviceHostId; readonly deviceId: string }) =>
  `${device.hostId}\u0000${device.deviceId}`;

/**
 * Overlapping opens of one device by one thread replace each other's session, and either can still
 * fail. This decides what a failure leaves behind; the caller applies it under the lifecycle lock.
 */
export const makeProvisionalOpens = () => {
  const attempts = new WeakMap<DeviceSession, OpenAttempt>();
  // Leases no viewer owns for good yet: every open that has used one is pending or failed.
  const leases = new Map<string, ProvisionalLease>();

  const statusOf = (session: DeviceSession) => attempts.get(session)?.status ?? "committed";

  // A listing that misses a new lease can leave the session on another id than the one allocated.
  const deviceOf = (attempt: OpenAttempt) => attempt.allocated ?? attempt.session;

  const begin = (): OpenAttempt => ({ status: "pending" });

  const allocate = (attempt: OpenAttempt, hostId: DeviceHostId, deviceId: string) => {
    attempt.allocated = { hostId, deviceId };
    leases.set(leaseKey(attempt.allocated), { allocator: attempt });
  };

  const publish = (
    attempt: OpenAttempt,
    session: DeviceSession,
    replaced: DeviceSession | undefined,
  ) => {
    attempt.session = session;
    attempt.predecessor = replaced;
    attempts.set(session, attempt);
  };

  const commit = (attempt: OpenAttempt) => {
    attempt.status = "committed";
    attempt.predecessor = undefined;
    const device = deviceOf(attempt);
    if (!device) return;
    const lease = leases.get(leaseKey(device));
    // While its allocator is pending, a lease another open joined still ends with the allocator
    // if that viewer has left by then.
    if (lease && lease.allocator.status !== "pending") leases.delete(leaseKey(device));
  };

  const fail = (attempt: OpenAttempt, sessions: ReadonlyArray<DeviceSession>): OpenRollback => {
    attempt.status = "failed";
    const { session } = attempt;
    const retire = session && sessions.includes(session) ? session : undefined;
    let restore = retire && attempt.predecessor;
    while (restore && statusOf(restore) === "failed") {
      restore = attempts.get(restore)?.predecessor;
    }

    const device = deviceOf(attempt);
    const lease = device && leases.get(leaseKey(device));
    if (!device || !lease || lease.allocator.status === "pending") return { retire, restore };
    const surviving = [...sessions, ...(restore ? [restore] : [])].filter(
      (other) =>
        other !== retire && other.hostId === device.hostId && other.deviceId === device.deviceId,
    );
    if (surviving.length === 0)
      return { retire, restore, endLease: { hostId: device.hostId, deviceId: device.deviceId } };
    if (surviving.some((other) => statusOf(other) === "committed")) leases.delete(leaseKey(device));
    return { retire, restore };
  };

  const leaseEnded = (device: { readonly hostId: DeviceHostId; readonly deviceId: string }) =>
    void leases.delete(leaseKey(device));

  return { begin, allocate, publish, commit, fail, leaseEnded };
};

/** Puts `restore` where it was opened: the newest session is a thread's default device. */
export const restoreSession = (
  sessions: ReadonlyArray<DeviceSession>,
  retire: DeviceSession,
  restore: DeviceSession,
): ReadonlyArray<DeviceSession> => {
  const kept = sessions.filter((session) => session !== retire);
  const later = kept.findIndex((session) => session.openedAt > restore.openedAt);
  return kept.toSpliced(later === -1 ? kept.length : later, 0, restore);
};
