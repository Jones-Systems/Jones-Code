import type { Bootstrap, Request } from "../serverCompute/protocol.ts";
import type { ComputeRequestTiming } from "./observations.ts";
import type { SqliteReaderObservation } from "@t3tools/shared/jones/sqliteReaderContracts";

interface DiagnosticIdentity {
  readonly pid?: number | undefined;
  readonly bootstrap?: Bootstrap | undefined;
  readonly requestId?: number | undefined;
  readonly operation?: Request["operation"] | undefined;
  readonly token?: Request["token"] | undefined;
  readonly role?: "path" | "positive-grep" | "absent-grep" | "other";
}
interface DiagnosticCpu {
  readonly process: { readonly user: number; readonly system: number };
  readonly thread: { readonly user: number; readonly system: number };
}
type ResourceStage = "batch" | "clock-ticks" | "pid" | "stat" | "status" | "task" | "fd" | "fdinfo";
export type DiagnosticEvent = DiagnosticIdentity & {
  readonly atMs: number;
  readonly phase: string;
} & (
    | {
        readonly kind: "resource";
        readonly readId: number;
        readonly stage: ResourceStage;
        readonly periodic?: boolean | undefined;
        readonly edge: "begin" | "end" | "error";
        readonly attempted?: number | undefined;
        readonly completed?: number | undefined;
        readonly errors?: number | undefined;
        readonly errno?: string | undefined;
        readonly raw?: string | undefined;
        readonly startTimeTicks?: string | undefined;
        readonly clockTicks?: number | undefined;
        readonly cpu?: DiagnosticCpu | undefined;
      }
    | {
        readonly kind: "lifecycle";
        readonly event:
          | "spawn"
          | "ready"
          | "register-complete"
          | "go"
          | "nativeReady"
          | "loaded"
          | "terminate-request"
          | "captured-exit"
          | "captured-close"
          | "parent-send"
          | "terminal-receive"
          | "disarm"
          | "settle";
        readonly code?: number | null;
        readonly signal?: string | null;
        readonly timing?: ComputeRequestTiming | undefined;
      }
    | {
        readonly kind: "qualification";
        readonly event:
          | "phase-begin"
          | "phase-end"
          | "checkpoint-begin"
          | "checkpoint-end"
          | "reserve-begin"
          | "reserve-end"
          | "reserve-error"
          | "register-begin"
          | "register-end"
          | "register-error"
          | "retired-begin"
          | "retired-end"
          | "retired-error"
          | "retire-begin"
          | "retire-resolved"
          | "retire-error"
          | "request-begin"
          | "request-end"
          | "request-error"
          | "request-timing"
          | "loop-window-begin"
          | "loop-window-end";
        readonly timing?: ComputeRequestTiming | undefined;
        readonly cpu?: DiagnosticCpu | undefined;
        readonly loop?: { readonly p99Ms: number; readonly maxMs: number };
        readonly raw?: string | undefined;
      }
    | {
        readonly kind: "combined";
        readonly event:
          | "window-begin"
          | "window-end"
          | "database-begin"
          | "database-ready"
          | "sql-load-begin"
          | "sql-load-end"
          | "compute-begin"
          | "compute-end"
          | "reader-begin"
          | "reader-end"
          | "reader-observation"
          | "writer-begin"
          | "writer-end"
          | "control-begin"
          | "control-end";
        readonly index?: number | undefined;
        readonly observation?: SqliteReaderObservation | undefined;
        readonly cpu?: DiagnosticCpu | undefined;
      }
  );
export type DiagnosticSink = (event: DiagnosticEvent) => void;

/** Retention loss is sticky; a full sink never changes the measured operation. */
export function diagnosticTrace(capacity: number) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1_000_000)
    throw new Error("Invalid diagnostic trace capacity");
  const rows: DiagnosticEvent[] = [];
  let attempted = 0,
    overflow = false;
  return {
    get rows(): readonly DiagnosticEvent[] {
      return rows;
    },
    append(event: DiagnosticEvent): void {
      attempted++;
      if (rows.length < capacity) rows.push(event);
      else overflow = true;
    },
    report: () => ({
      capacity,
      attempted,
      retained: rows.length,
      dropped: attempted - rows.length,
      overflow,
    }),
  };
}
