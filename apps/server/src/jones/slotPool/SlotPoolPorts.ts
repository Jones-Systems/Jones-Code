import type { IsoDateTime, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedTaskLiveness } from "@t3tools/contracts/jones/delegatedTaskLiveness";
import type { SlotPoolId, SlotPoolTemplate } from "@t3tools/contracts/jones/slotPool";
import type {
  OrchestratorMcpFailure,
  OrchestratorMcpTerminalDelegatedTaskStatus,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type {
  SlotPoolRecord,
  SlotPoolSlotRecord,
  StoredSlotPoolTemplate,
} from "./SlotPoolStore.ts";

export interface SlotPoolCallerContext {
  readonly parentThreadId: ThreadId;
  readonly parentRunId: RunId;
  readonly parentNodeId: NodeId;
  readonly parentProviderInstanceId: SlotPoolRecord["parentProviderInstanceId"];
  readonly parentProviderSessionId: string;
  readonly parentEnvironmentId: SlotPoolRecord["parentEnvironmentId"];
}

export type SlotAdmissionTarget =
  | { readonly skipLocalBroker: true }
  | {
      readonly skipLocalBroker: false;
      readonly key: string;
      readonly threadId: ThreadId;
      readonly runId?: RunId | null | undefined;
    };

export interface SlotLaunchRequest {
  readonly pool: SlotPoolRecord;
  readonly slotIndex: number;
  readonly generation: number;
  readonly clientRequestId: string;
  readonly prompt: string;
  readonly title: string | undefined;
}

export type SlotLaunchOutcome =
  | {
      readonly kind: "accepted";
      readonly taskId: NodeId;
      readonly childThreadId: ThreadId | null;
      readonly childRunId: RunId | null;
      readonly liveness: DelegatedTaskLiveness;
      readonly lastEvidenceAt: IsoDateTime | null;
      readonly error?: string | null | undefined;
    }
  | {
      readonly kind: "unknown";
      readonly taskId?: NodeId | null | undefined;
      readonly childThreadId?: ThreadId | null | undefined;
      readonly childRunId?: RunId | null | undefined;
      readonly lastEvidenceAt?: IsoDateTime | null | undefined;
      readonly error: string;
    }
  | {
      readonly kind: "failed";
      readonly error: string;
    };

export type SlotInspectionOutcome =
  | {
      readonly kind: "live";
      readonly taskId: NodeId;
      readonly childThreadId: ThreadId | null;
      readonly childRunId: RunId | null;
      readonly liveness: "starting" | "active" | "needs_input";
      readonly lastEvidenceAt: IsoDateTime | null;
    }
  | {
      readonly kind: "terminal";
      /** Null for a leaf that never started. */
      readonly taskId: NodeId | null;
      readonly childThreadId: ThreadId | null;
      readonly childRunId: RunId | null;
      readonly status: OrchestratorMcpTerminalDelegatedTaskStatus;
      readonly error: string | null;
      readonly lastEvidenceAt: IsoDateTime | null;
    }
  | {
      readonly kind: "unknown";
      readonly taskId?: NodeId | null | undefined;
      readonly childThreadId?: ThreadId | null | undefined;
      readonly childRunId?: RunId | null | undefined;
      readonly error: string;
      readonly lastEvidenceAt: IsoDateTime | null;
    };

export type SlotLeafEnding =
  | { readonly kind: "open" }
  | {
      /** It may still be running, whatever its task says. */
      readonly kind: "unconfirmed";
      readonly error: string;
      readonly lastEvidenceAt: IsoDateTime | null;
    }
  | {
      readonly kind: "ended";
      readonly status: OrchestratorMcpTerminalDelegatedTaskStatus;
      readonly error: string | null;
      readonly lastEvidenceAt: IsoDateTime | null;
    };

export class SlotPoolLauncher extends Context.Service<
  SlotPoolLauncher,
  {
    readonly preparePoolCreation: (
      scope: McpThreadInvocationScope,
      template: SlotPoolTemplate,
    ) => Effect.Effect<
      {
        readonly caller: SlotPoolCallerContext;
        readonly storedTemplate: StoredSlotPoolTemplate;
      },
      OrchestratorMcpFailure
    >;
    readonly resolveAdmissionTarget: (input: {
      readonly pool: SlotPoolRecord;
      readonly slotIndex: number;
      readonly generation: number;
      readonly clientRequestId: string;
    }) => SlotAdmissionTarget;
    readonly launchSlot: (request: SlotLaunchRequest) => Effect.Effect<SlotLaunchOutcome>;
    /** Looks for what became of a slot's leaf. Never launches anything. */
    readonly inspectSlot: (
      pool: SlotPoolRecord,
      slot: SlotPoolSlotRecord,
    ) => Effect.Effect<SlotInspectionOutcome>;
    /**
     * Whether the leaf has ended, from its task here. Never asks another computer. Fails when the
     * task can't be read, which says nothing about the leaf.
     */
    readonly readEnding: (
      pool: SlotPoolRecord,
      taskId: NodeId,
    ) => Effect.Effect<SlotLeafEnding, OrchestratorMcpFailure>;
    /** Whether the thread was archived or deleted. Fails when that can't be read. */
    readonly isThreadStopped: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, OrchestratorMcpFailure>;
  }
>()("t3/jones/slotPool/SlotPoolPorts/SlotPoolLauncher") {}

export type SlotPoolWakeEvent =
  | {
      readonly kind: "breaker_tripped";
      readonly poolId: SlotPoolId;
      readonly parentThreadId: ThreadId;
      readonly tripCount: number;
      readonly reason: string;
      readonly countsSummary: string;
    }
  | {
      readonly kind: "slot_failed";
      readonly poolId: SlotPoolId;
      readonly parentThreadId: ThreadId;
      readonly slotIndex: number;
      readonly generation: number;
      readonly taskId: NodeId | null;
      readonly childThreadId: ThreadId | null;
      readonly error: string;
    }
  | {
      readonly kind: "slot_needs_input";
      readonly poolId: SlotPoolId;
      readonly parentThreadId: ThreadId;
      readonly slotIndex: number;
      readonly generation: number;
      readonly taskId: NodeId | null;
      readonly childThreadId: ThreadId | null;
      readonly detail: string;
      readonly dedupeKey: string;
    }
  | {
      /** `slot_quarantined`: nobody could say what became of it, so a person has to. */
      readonly kind: "slot_unknown" | "slot_quarantined";
      readonly poolId: SlotPoolId;
      readonly parentThreadId: ThreadId;
      readonly slotIndex: number;
      readonly generation: number;
      readonly taskId: NodeId | null;
      readonly childThreadId: ThreadId | null;
      readonly error: string;
      /** When the slot got into this state. One leaf can get there more than once. */
      readonly since: IsoDateTime;
    }
  | {
      readonly kind: "pool_drained";
      readonly poolId: SlotPoolId;
      readonly parentThreadId: ThreadId;
      readonly completed: number;
      readonly failed: number;
    };

/** Names one notice for good: saying it again under this key never tells the parent twice. */
export const wakeEventKey = (event: SlotPoolWakeEvent): string => {
  switch (event.kind) {
    case "breaker_tripped":
      return `breaker:${event.poolId}:trip:${event.tripCount}`;
    case "slot_failed":
      return `failed:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}`;
    case "slot_needs_input":
      return `needs-input:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}:${event.dedupeKey}`;
    case "slot_unknown":
      return `unknown:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}:${event.since}`;
    case "slot_quarantined":
      return `quarantined:${event.poolId}:slot:${event.slotIndex}:gen:${event.generation}:${event.since}`;
    case "pool_drained":
      return `drained:${event.poolId}`;
  }
};

export class SlotPoolNotifier extends Context.Service<
  SlotPoolNotifier,
  {
    /** Sending the same event again never tells the parent twice. */
    readonly wakeParent: (event: SlotPoolWakeEvent) => Effect.Effect<void, OrchestratorMcpFailure>;
  }
>()("t3/jones/slotPool/SlotPoolPorts/SlotPoolNotifier") {}
