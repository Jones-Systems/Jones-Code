// oxlint-disable effecttsgo/node-builtin-import -- C4 SQLite adapter; lock order is common-store guard then the producer's publication.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import { exists, openAbsolute, physicalPath } from "./Filesystem.ts";
import type { Binding } from "./OutputAttestation.ts";

export const RESERVATION_DDL =
  "CREATE TABLE reservations (admin_id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, record TEXT NOT NULL)";

const transactions = new Map<string, Promise<unknown>>();
export const reservationQueueSizeForTesting = () => transactions.size;

export async function reservationTransaction<T>(
  bound: Pick<Binding, "git_common_dir" | "admin_id">,
  action: (db: NodeSqlite.DatabaseSync) => Promise<T>,
  timeoutMs = 5000,
): Promise<T> {
  if (!(await exists(bound.git_common_dir))) throw new Error("reservation_store_absent");
  const path = NodePath.join(
    await physicalPath(bound.git_common_dir),
    "workspace-lifecycle",
    "reservations.sqlite3",
  );
  // Queue before opening the store. A synchronous SQLite wait would also block
  // the current holder from resuming its asynchronous action and committing.
  const previous = transactions.get(path) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => transact(path, action, timeoutMs));
  transactions.set(path, current);
  try {
    return await current;
  } finally {
    if (transactions.get(path) === current) transactions.delete(path);
  }
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

async function beginImmediate(db: NodeSqlite.DatabaseSync, timeoutMs: number) {
  db.exec("PRAGMA busy_timeout=0");
  const budget = Number.isFinite(timeoutMs) ? Math.max(0, Math.trunc(timeoutMs)) : 0;
  const deadline = performance.now() + budget;
  let delay = 5;
  for (;;) {
    try {
      db.exec("BEGIN IMMEDIATE");
      return;
    } catch (cause) {
      // node:sqlite exposes SQLite's primary result code in the low byte.
      const errcode = (cause as { errcode?: unknown } | null)?.errcode;
      if (typeof errcode !== "number") throw cause;
      const code = errcode & 0xff;
      const remaining = deadline - performance.now();
      if (remaining <= 0 || (code !== SQLITE_BUSY && code !== SQLITE_LOCKED)) throw cause;
      // Leave room for another attempt when the remaining budget is shorter than the backoff.
      await NodeTimersPromises.setTimeout(Math.min(delay, remaining / 2));
      if (performance.now() >= deadline) throw cause;
      delay = Math.min(delay * 2, 50);
    }
  }
}

async function transact<T>(
  path: string,
  action: (db: NodeSqlite.DatabaseSync) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const parent = NodePath.dirname(path);
  const common = await openAbsolute(NodePath.dirname(parent), true);
  await common.close();
  await NodeFSP.mkdir(parent, { mode: 0o700 }).catch((cause) => {
    if (cause.code !== "EEXIST") throw cause;
  });
  const directory = await openAbsolute(parent, true);
  await directory.close();
  if (!(await exists(path))) {
    const temp = await NodeFSP.mkdtemp(NodePath.join(parent, ".reservation-init-"));
    try {
      const staged = NodePath.join(temp, "store");
      const initial = new NodeSqlite.DatabaseSync(staged);
      try {
        initial.exec(RESERVATION_DDL + "; PRAGMA user_version=1;");
      } finally {
        initial.close();
      }
      await NodeFSP.link(staged, path).catch((cause) => {
        if (cause.code !== "EEXIST") throw cause;
      });
    } finally {
      await NodeFSP.rm(temp, { recursive: true, force: true });
    }
  }
  const file = await openAbsolute(path);
  try {
    const s = await file.stat();
    if (!s.isFile() || s.uid !== process.getuid?.()) throw new Error("reservation_unverifiable");
  } finally {
    await file.close();
  }
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    await beginImmediate(db, timeoutMs);
    if (
      db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
      db.prepare("SELECT sql FROM sqlite_master WHERE name='reservations'").get()?.sql !==
        RESERVATION_DDL
    )
      throw new Error("reservation_unverifiable");
    const result = await action(db);
    db.exec("COMMIT");
    return result;
  } finally {
    if (db.isOpen) {
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
      } finally {
        db.close();
      }
    }
  }
}

export async function participantGuard<T>(
  bound: Pick<Binding, "git_common_dir" | "admin_id">,
  action: () => Promise<T>,
  timeoutMs = 5000,
): Promise<T> {
  if (!(await exists(bound.git_common_dir))) return action();
  return reservationTransaction(
    bound,
    async (db) => {
      if (db.prepare("SELECT 1 FROM reservations WHERE admin_id=?").get(bound.admin_id))
        throw new Error("retiring");
      return action();
    },
    timeoutMs,
  );
}
