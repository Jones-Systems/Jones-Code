import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HistorySource } from "@t3tools/contracts/jones/historyMirror";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadReadInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isPeerTransportFailure } from "../peerTransport/PeerMcpTransport.ts";
import type * as HistoryMirror from "./HistoryMirror.ts";

/** The only tools a mirror answers. Every write, send, wait, launch and delegation stays live. */
const MIRROR_READ_TOOLS = new Set(["t3_thread_list", "t3_thread_search", "t3_thread_read"]);
export const isMirrorReadTool = (name: string) => MIRROR_READ_TOOLS.has(name);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Removes `historySource`, which older peers would reject as an unknown argument. */
export const withoutHistorySource = <P extends object>(params: P) => {
  const { historySource, ...rest } = params as P & { readonly historySource?: HistorySource };
  return { historySource, params: rest as Omit<P, "historySource"> };
};

/** A call naming this environment has nothing to fall back to. */
export const checkLocalHistorySource = (name: string, params: object) =>
  isMirrorReadTool(name) &&
  (params as { readonly historySource?: HistorySource }).historySource === "mirror"
    ? Effect.fail(invalid("historySource 'mirror' needs a linked environmentId."))
    : Effect.void;

const operation = (
  name: string,
  params: Record<string, unknown>,
): HistoryMirror.MirrorOperation | OrchestratorMcpFailure => {
  if (name === "t3_thread_list") {
    const input = params as Omit<OrchestratorMcpThreadListInput, "environmentId">;
    return {
      type: "list",
      input: {
        ...(input.projectId === undefined || input.allProjects === true
          ? {}
          : { projectId: input.projectId }),
        ...(input.titleContains === undefined ? {} : { titleContains: input.titleContains }),
        ...(input.settled === undefined ? {} : { settled: input.settled }),
        ...(input.snoozed === undefined ? {} : { snoozed: input.snoozed }),
        ...(input.includeSubagents === undefined
          ? {}
          : { includeSubagents: input.includeSubagents }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
    };
  }
  if (name === "t3_thread_search") {
    const input = params as {
      readonly query: string;
      readonly projectId?: string;
      readonly limit?: number;
    };
    return {
      type: "search",
      input: {
        query: input.query,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId as never }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      },
    };
  }
  const input = params as Omit<OrchestratorMcpThreadReadInput, "environmentId">;
  if (input.contentEvidence !== undefined || input.childProgressForRunId !== undefined)
    return invalid(
      "Content evidence and child progress need the live source; a mirror cannot answer them.",
    );
  return {
    type: "read",
    input: {
      threadId: input.threadId,
      ...(input.view === undefined ? {} : { view: input.view }),
      ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
      ...(input.textOffset === undefined ? {} : { textOffset: input.textOffset }),
      ...(input.afterPosition === undefined ? {} : { afterPosition: input.afterPosition }),
      ...(input.beforePosition === undefined ? {} : { beforePosition: input.beforePosition }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.runLimit === undefined ? {} : { runLimit: input.runLimit }),
      ...(input.maxCharsPerItem === undefined
        ? {}
        : { maxCharsPerItem: Math.min(input.maxCharsPerItem, 20_000) }),
    },
  };
};

const liveProvenance = (target: EnvironmentId) => ({
  source: "live" as const,
  readOnly: false,
  authoritativeEnvironmentId: target,
});

/**
 * A linked read with `historySource`. `live` never falls back; `mirror` never asks the source;
 * `auto` (the default) asks the source and falls back only when the peer could not be reached.
 * Refusals the source gives while online (denied, not found, invalid) are its answer.
 */
export const routeRead = <A, R>(input: {
  readonly name: string;
  readonly target: EnvironmentId;
  readonly params: Record<string, unknown>;
  readonly mirror: Option.Option<HistoryMirror.HistoryMirror["Service"]>;
  readonly live: (params: Record<string, unknown>) => Effect.Effect<A, OrchestratorMcpFailure, R>;
}): Effect.Effect<A, OrchestratorMcpFailure, R> => {
  const { historySource = "auto", params } = withoutHistorySource(input.params);
  const fromMirror = Effect.gen(function* () {
    if (input.mirror._tag === "None")
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "No read-only history mirror is available in this environment.",
      });
    const op = operation(input.name, params);
    if (isMcpFailure(op)) return yield* op;
    return (yield* input.mirror.value.mirrorRead(input.target, op)) as A;
  });
  if (historySource === "mirror") return fromMirror;
  const live = input
    .live(params)
    .pipe(
      Effect.map((result) =>
        result !== null && typeof result === "object" && !("historyProvenance" in result)
          ? ({ ...result, historyProvenance: liveProvenance(input.target) } as A)
          : result,
      ),
    );
  if (historySource === "live") return live;
  return live.pipe(
    Effect.catchIf(isPeerTransportFailure, (unreachable) =>
      fromMirror.pipe(
        // When no mirror can answer either, the agent hears the original transport failure.
        Effect.catchIf(
          (failure) => failure.code === "orchestration_error",
          () => Effect.fail(unreachable),
        ),
      ),
    ),
  );
};
