import type * as Effect from "effect/Effect";
import type {
  PhysicalProcessObservation,
  ProviderRuntimeBinding,
} from "@t3tools/contracts/jones/providerRuntimeIdentity";

declare const privateGuard: unique symbol;
export interface NativeProviderExecutionGuard {
  readonly [privateGuard]: true;
}

export type ProviderRuntimeObservation =
  | {
      readonly status: "working" | "monitoring" | "busy" | "idle";
      readonly binding: ProviderRuntimeBinding;
      readonly observedAt: string;
      readonly backgroundCoverage?: "complete" | "partial";
    }
  | { readonly status: "unknown"; readonly reason: string };

export type ProviderGoalReasonCode =
  | "goal_null"
  | "goal_present"
  | "no_session"
  | "session_stopped"
  | "instance_mismatch"
  | "native_cursor_missing"
  | "unsupported"
  | "timeout"
  | "malformed"
  | "goal_field_omitted"
  | "rpc_error"
  | "context_changed";

export interface ProviderGoalReadResult {
  readonly nativeThreadId: string | null;
  readonly state: "inactive" | "active" | "unknown";
  readonly reasonCode: ProviderGoalReasonCode;
}

export interface PhysicalProcessLease {
  readonly runtimeGeneration: string;
  readonly capture: Effect.Effect<PhysicalProcessObservation>;
}

export interface ProviderGoalControlInput {
  readonly providerThread: import("@t3tools/contracts/orchestrationV2").OrchestrationV2ProviderThread;
  readonly action: "read" | "pause" | "clear" | "replace";
  readonly objective?: string;
  readonly revalidate: Effect.Effect<boolean>;
}
export interface ProviderGoalControlResult {
  readonly outcome: "observed" | "applied" | "unsupported" | "unavailable" | "stale" | "unknown";
  readonly goal: import("@t3tools/contracts/orchestrationV2").OrchestrationV2ProviderGoal | null;
  readonly reason: string;
}
