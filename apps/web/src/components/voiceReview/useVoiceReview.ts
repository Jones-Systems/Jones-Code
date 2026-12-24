import { RegistryContext } from "@effect/atom-react";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import { createPromptReads } from "@t3tools/client-runtime/jones/prompt-sync";
import * as ManagedRelay from "@t3tools/client-runtime/relay";
import {
  type AtomCommand,
  createEnvironmentCommand,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  fetchVoiceReviewDraft,
  fetchVoiceReviewDrafts,
  fetchVoiceReviewSendOptions,
  mutateVoiceReviewDraft,
  sendReviewedVoiceDraft,
  fetchVoiceReviewRecent,
  fetchThreadRegistrySnapshotPages,
  fetchThreadRegistryWorkstreams,
  fetchVoiceReviewDiagnostics,
  fetchVoiceReviewHoldSettings,
  updateVoiceReviewHoldSettings,
  correctThreadRegistryAssociation,
  VoiceReviewNotDispatchedError,
} from "@t3tools/client-runtime/voice-review";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ThreadRegistryAssociationPayload,
  ThreadRegistryComposedSnapshot,
} from "@t3tools/contracts/threadRegistry";
import type {
  VoiceReviewAction,
  VoiceReviewHoldSettingsPayload,
  VoiceReviewMutationPayload,
  VoiceReviewSendReviewedPayload,
} from "@t3tools/contracts/voiceReview";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Cause from "effect/Cause";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useContext } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { documentVisibility, type VoiceReviewReads } from "./promptReads";

const requestContext = Effect.gen(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) return yield* new VoiceReviewNotDispatchedError({});
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelay.ManagedRelayDpopSigner);
  return { prepared: prepared.value, signer };
});

const list = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:list",
  execute: Effect.fn("web-voice-review:list")(function* (scope: "pending" | "recent") {
    return yield* fetchVoiceReviewDrafts({ ...(yield* requestContext), scope, limit: 50 });
  }),
});
const get = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:get",
  execute: Effect.fn("web-voice-review:get")(function* (id: string) {
    return yield* fetchVoiceReviewDraft({ ...(yield* requestContext), id });
  }),
});
const mutate = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:mutate",
  execute: Effect.fn("web-voice-review:mutate")(function* (input: {
    id: string;
    action: VoiceReviewAction;
    payload: VoiceReviewMutationPayload;
  }) {
    return yield* mutateVoiceReviewDraft({ ...(yield* requestContext), ...input });
  }),
});
const sendOptions = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:send-options",
  execute: Effect.fn("web-voice-review:send-options")(function* (id: string) {
    return yield* fetchVoiceReviewSendOptions({ ...(yield* requestContext), id });
  }),
});
const sendReviewed = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:send-reviewed",
  execute: Effect.fn("web-voice-review:send-reviewed")(function* (input: {
    id: string;
    payload: VoiceReviewSendReviewedPayload;
  }) {
    return yield* sendReviewedVoiceDraft({ ...(yield* requestContext), ...input });
  }),
});

const recent = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:recent",
  execute: Effect.fn("web-voice-review:recent")(function* () {
    return yield* fetchVoiceReviewRecent({ ...(yield* requestContext), limit: 50 });
  }),
});
const registry = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:registry",
  execute: Effect.fn("web-voice-review:registry")(function* () {
    return yield* fetchThreadRegistrySnapshotPages({ ...(yield* requestContext), limit: 200 });
  }),
});
const workstreams = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:workstreams",
  execute: Effect.fn("web-voice-review:workstreams")(function* () {
    return yield* fetchThreadRegistryWorkstreams(yield* requestContext);
  }),
});
const diagnostics = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:diagnostics",
  execute: Effect.fn("web-voice-review:diagnostics")(function* (id: string) {
    return yield* fetchVoiceReviewDiagnostics({ ...(yield* requestContext), id });
  }),
});
const association = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:association",
  execute: Effect.fn("web-voice-review:association")(function* (
    payload: ThreadRegistryAssociationPayload,
  ) {
    return yield* correctThreadRegistryAssociation({ ...(yield* requestContext), payload });
  }),
});

const holdSettings = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:hold-settings",
  execute: Effect.fn("web-voice-review:hold-settings")(function* () {
    return yield* fetchVoiceReviewHoldSettings(yield* requestContext);
  }),
});
const updateHoldSettings = createEnvironmentCommand(connectionAtomRuntime, {
  label: "web-voice-review:update-hold-settings",
  execute: Effect.fn("web-voice-review:update-hold-settings")(function* (
    payload: VoiceReviewHoldSettingsPayload,
  ) {
    return yield* updateVoiceReviewHoldSettings({ ...(yield* requestContext), payload });
  }),
});

/** Review time for one environment's configured prompt source; null means the server predates it. */
export function useVoiceReviewHoldSettings(environmentId: EnvironmentId) {
  const runRead = useAtomCommand(holdSettings, { reportFailure: false, reportDefect: false });
  const runUpdate = useAtomCommand(updateHoldSettings, {
    reportFailure: false,
    reportDefect: false,
  });
  return {
    read: async () => {
      const result = await runRead({ environmentId, input: undefined });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    update: async (payload: VoiceReviewHoldSettingsPayload) => {
      const result = await runUpdate({ environmentId, input: payload });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
  };
}

export function useVoiceReview(environmentId: EnvironmentId) {
  const atomRegistry = useContext(RegistryContext);
  const runList = useAtomCommand(list, { reportFailure: false, reportDefect: false });
  const runGet = useAtomCommand(get, { reportFailure: false, reportDefect: false });
  const runMutate = useAtomCommand(mutate, { reportFailure: false, reportDefect: false });
  const runSendOptions = useAtomCommand(sendOptions, { reportFailure: false, reportDefect: false });
  const runSendReviewed = useAtomCommand(sendReviewed, {
    reportFailure: false,
    reportDefect: false,
  });
  const runRecent = useAtomCommand(recent, { reportFailure: false, reportDefect: false });
  const runRegistry = useAtomCommand(registry, { reportFailure: false, reportDefect: false });
  const runWorkstreams = useAtomCommand(workstreams, { reportFailure: false, reportDefect: false });
  const runDiagnostics = useAtomCommand(diagnostics, { reportFailure: false, reportDefect: false });
  const runAssociation = useAtomCommand(association, { reportFailure: false, reportDefect: false });
  const review = {
    recent: async () => {
      const result = await runRecent({ environmentId, input: undefined });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    registry: async () => {
      const result = await runRegistry({ environmentId, input: undefined });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    workstreams: async () => {
      const result = await runWorkstreams({ environmentId, input: undefined });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    diagnostics: async (id: string) => {
      const result = await runDiagnostics({ environmentId, input: id });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    correctAssociation: async (payload: ThreadRegistryAssociationPayload) => {
      const result = await runAssociation({ environmentId, input: payload });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
  };
  const fetchList = async (scope: "pending" | "recent") => {
    const result = await runList({ environmentId, input: scope });
    if (result._tag === "Failure") throw Cause.squash(result.cause);
    return result.value;
  };
  const transport = {
    sendOptions: async (id: string) => {
      const result = await runSendOptions({ environmentId, input: id });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    sendReviewed: async (id: string, payload: VoiceReviewSendReviewedPayload) => {
      const result = await runSendReviewed({ environmentId, input: { id, payload } });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    get: async (id: string) => {
      const result = await runGet({ environmentId, input: id });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
    mutate: async (id: string, action: VoiceReviewAction, payload: VoiceReviewMutationPayload) => {
      const result = await runMutate({ environmentId, input: { id, action, payload } });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    },
  };
  return { fetchList, transport, review, reads: sharedReads(atomRegistry, environmentId) };
}

const readsByRegistry = new WeakMap<
  AtomRegistry.AtomRegistry,
  Map<EnvironmentId, VoiceReviewReads>
>();

/**
 * One environment's Prompts reads, shared by every view on this registry so a reopened tab
 * starts from the last values instead of a cold probe. Values stay in memory only and are
 * dropped a few minutes after the last view leaves.
 */
function sharedReads(atomRegistry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) {
  let byEnvironment = readsByRegistry.get(atomRegistry);
  if (byEnvironment === undefined) {
    byEnvironment = new Map();
    readsByRegistry.set(atomRegistry, byEnvironment);
  }
  let reads = byEnvironment.get(environmentId);
  if (reads === undefined) {
    const run = async <W, A, E>(
      command: AtomCommand<{ environmentId: EnvironmentId; input: W }, A, E>,
      input: W,
    ) => {
      const result = await runAtomCommand(
        atomRegistry,
        command,
        { environmentId, input },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      return result.value;
    };
    reads = createPromptReads(
      {
        pending: () => run(list, "pending" as const),
        recent: () => run(recent, undefined),
        registry: (): Promise<ThreadRegistryComposedSnapshot> => run(registry, undefined),
        workstreams: () => run(workstreams, undefined),
      },
      { visibility: documentVisibility },
    );
    byEnvironment.set(environmentId, reads);
  }
  return reads;
}
