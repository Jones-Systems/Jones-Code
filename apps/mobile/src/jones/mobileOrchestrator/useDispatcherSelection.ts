import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CreateThreadInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  DispatcherSlotError,
  type DispatcherBindInput,
  type DispatcherRotateInput,
} from "@t3tools/contracts/jones/dispatcher";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { editDispatcherFailoverOrder } from "@t3tools/shared/dispatcherFailoverOrder";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { saveMobilePreferences } from "../../state/preferences";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { assignOrchestratorDraft, flushComposerDrafts } from "../../state/use-composer-drafts";
import { orchestratorDraftKey, UNASSIGNED_ORCHESTRATOR_DRAFT } from "./draft";
import { dispatcherSelectionBlocker, type DispatcherHost } from "./dispatcherFailover";
import { bindDispatcher, dispatcherSlotsEnabled, rotateDispatcher } from "./dispatcherSync";
import { useManualThreadOverride } from "./useManualThreadOverride";
import type { NewDispatcherSettings } from "./NewDispatcherProjectPicker";

type Selection =
  | { kind: "bind"; environmentId: EnvironmentId; input: DispatcherBindInput }
  | { kind: "rotate"; environmentId: EnvironmentId; input: DispatcherRotateInput }
  | { kind: "create"; environmentId: EnvironmentId; input: CreateThreadInput }
  | { kind: "save"; environmentId: EnvironmentId; ref: ScopedThreadRef; legacy: boolean };

const isSlotError = Schema.is(DispatcherSlotError);

export function useDispatcherSelection(
  draftKey: string,
  hosts: readonly DispatcherHost[],
  order: readonly EnvironmentId[],
  onSelected: () => void,
  onManualSelected: () => void,
) {
  const gt = useGT();
  const manual = useManualThreadOverride(onManualSelected);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const createThread = useAtomCommand(threadEnvironment.create);
  const bindSlot = useAtomCommand(bindDispatcher);
  const rotateSlot = useAtomCommand(rotateDispatcher);
  const pending = useRef<Selection | null>(null);
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingStage, setPendingStage] = useState<"create" | "save" | null>(null);

  async function saveDispatcher(ref: ScopedThreadRef, legacy: boolean) {
    const result = await savePreferences({
      optimistic: false,
      transform: (current) =>
        current.manualThreadOverride
          ? {}
          : {
              ...(legacy ? { mobileOrchestratorTarget: ref } : {}),
              dispatcherFailoverOrder: editDispatcherFailoverOrder(
                current.dispatcherFailoverOrder,
                [
                  ref.environmentId,
                  ...(current.dispatcherFailoverOrder?.environmentIds ?? order).filter(
                    (id) => id !== ref.environmentId,
                  ),
                ],
              ),
            },
    });
    if (result._tag !== "Success") {
      setError(gt`Could not save the dispatcher preference.`);
      return;
    }
    if (result.value.manualThreadOverride || !dispatcherSlotsEnabled()) return;
    if (draftKey === UNASSIGNED_ORCHESTRATOR_DRAFT) {
      assignOrchestratorDraft(draftKey, orchestratorDraftKey(ref));
      try {
        await flushComposerDrafts();
      } catch {
        setError(gt`Dispatcher selected. Could not save the dispatcher draft.`);
        return;
      }
    }
    pending.current = null;
    setPendingStage(null);
    onSelected();
  }

  async function run(action: () => Promise<void>) {
    if (inFlight.current || !dispatcherSlotsEnabled()) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    await action()
      .catch(() => setError(gt`Could not finish selecting the dispatcher. Try again.`))
      .finally(() => {
        inFlight.current = false;
        setSaving(false);
      });
  }

  async function finishSelection() {
    const request = pending.current;
    if (!request) return;
    if (request.kind === "save") {
      await saveDispatcher(request.ref, request.legacy);
      return;
    }
    const { environmentId } = request;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      setError(gt`This environment cannot change the dispatcher right now.`);
      return;
    }
    if (request.kind === "create") {
      const result = await createThread({ environmentId, input: request.input });
      if (result._tag !== "Success") {
        setError(gt`Could not confirm dispatcher creation. Retry to check the same thread.`);
        return;
      }
      const ref = { environmentId, threadId: request.input.threadId };
      pending.current = { kind: "save", environmentId, ref, legacy: true };
      setPendingStage("save");
      await saveDispatcher(ref, true);
      return;
    }
    const result =
      request.kind === "bind"
        ? await bindSlot({ environmentId, input: request.input })
        : await rotateSlot({ environmentId, input: request.input });
    if (result._tag !== "Success") {
      const failure = squashAtomCommandFailure(result);
      if (isSlotError(failure) && failure.code !== "storage_unavailable") {
        pending.current = null;
        setPendingStage(null);
        setError(failure.message);
      } else {
        setError(gt`The dispatcher change is unconfirmed. Retry on the same environment.`);
      }
      return;
    }
    const binding = result.value.binding;
    if (!binding) {
      setError(gt`The dispatcher changed. Open the picker to check the slot.`);
      return;
    }
    const ref = { environmentId, threadId: binding.threadId };
    pending.current = { kind: "save", environmentId, ref, legacy: false };
    setPendingStage("save");
    await saveDispatcher(ref, false);
  }

  const begin = (environmentId: EnvironmentId, prepare: (host: DispatcherHost) => Selection) =>
    run(async () => {
      if (pending.current) {
        setError(gt`Retry the pending dispatcher change first.`);
        return;
      }
      const host = hosts.find((candidate) => candidate.environmentId === environmentId);
      const blocker = dispatcherSelectionBlocker(host);
      if (blocker === "subscription_failed") {
        setError(
          gt`This environment’s dispatcher subscription failed. Retry its connection, then try again.`,
        );
        return;
      }
      if (blocker === "connecting" || !host) {
        setError(gt`This environment’s dispatcher is still connecting.`);
        return;
      }
      pending.current = prepare(host);
      setPendingStage(
        pending.current.kind === "save" || pending.current.kind === "bind" ? "save" : "create",
      );
      await finishSelection();
    });

  return {
    ...manual,
    saving,
    error,
    pendingStage,
    clearError: () => setError(null),
    canClose: () => !inFlight.current,
    select: (ref: ScopedThreadRef) =>
      begin(ref.environmentId, (host) =>
        host.slot
          ? {
              kind: "bind",
              environmentId: ref.environmentId,
              input: {
                threadId: ref.threadId,
                expectedRevision: host.slot.revision,
                clientRequestId: makeTurnCommandMetadata().commandId,
              },
            }
          : { kind: "save", environmentId: ref.environmentId, ref, legacy: true },
      ),
    create: (
      project: EnvironmentProject,
      settings: NewDispatcherSettings,
      hostChoosesModel: boolean,
    ) =>
      begin(project.environmentId, (host) => {
        const metadata = makeTurnCommandMetadata();
        if (host.slot)
          return {
            kind: "rotate",
            environmentId: project.environmentId,
            input: {
              projectId: project.id,
              ...(hostChoosesModel ? {} : { modelSelection: settings.modelSelection }),
              expectedRevision: host.slot.revision,
              clientRequestId: metadata.commandId,
            },
          };
        return {
          kind: "create",
          environmentId: project.environmentId,
          input: {
            ...settings,
            commandId: CommandId.make(metadata.commandId),
            createdAt: metadata.createdAt,
            threadId: ThreadId.make(metadata.threadId),
            projectId: project.id,
            title: gt`Dispatcher`,
            creationSource: "mobile",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
          },
        };
      }),
    rotateOnHost: (environmentId: EnvironmentId, observedRevision?: number) =>
      begin(environmentId, (host) => ({
        kind: "rotate",
        environmentId,
        input: {
          ...(host.slot ? { expectedRevision: observedRevision ?? host.slot.revision } : {}),
          clientRequestId: makeTurnCommandMetadata().commandId,
        },
      })),
    retrySelection: () => run(finishSelection),
    setHostOrder: (ids: readonly EnvironmentId[]) =>
      run(async () => {
        const result = await savePreferences({
          optimistic: false,
          transform: (current) => ({
            dispatcherFailoverOrder: editDispatcherFailoverOrder(
              current.dispatcherFailoverOrder,
              ids,
            ),
          }),
        });
        if (result._tag !== "Success") setError(gt`Could not save the dispatcher failover order.`);
      }),
  };
}
