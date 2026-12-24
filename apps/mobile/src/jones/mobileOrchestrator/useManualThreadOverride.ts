import type { CreateThreadInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { saveMobilePreferences } from "../../state/preferences";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { flushComposerDrafts } from "../../state/use-composer-drafts";
import type { ManualThreadOverride } from "./manualThreadOverride";
import type { NewDispatcherSettings } from "./NewDispatcherProjectPicker";

type ThreadRef = Pick<ManualThreadOverride, "environmentId" | "threadId">;

export function useManualThreadOverride(onSelected: () => void) {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const createThread = useAtomCommand(threadEnvironment.create);
  const inFlight = useRef(false);
  const pending = useRef<{
    environmentId: EnvironmentId;
    input: CreateThreadInput;
    created: boolean;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingCreation, setPendingCreation] = useState(false);

  async function saveOverride(ref?: ThreadRef, reason?: string) {
    await flushComposerDrafts();
    const result = await savePreferences({
      optimistic: false,
      transform: () => ({
        manualThreadOverride: ref
          ? { ...ref, enabledAt: new Date().toISOString(), ...(reason ? { reason } : {}) }
          : undefined,
      }),
    });
    if (result._tag !== "Success") {
      setError(gt`Could not save the manual thread preference. Try again.`);
      return false;
    }
    onSelected();
    return true;
  }

  async function run(action: () => Promise<unknown>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    await action()
      .catch(() => setError(gt`Could not save the current draft. Try again.`))
      .finally(() => {
        setSaving(false);
        inFlight.current = false;
      });
  }

  async function finishCreation() {
    const request = pending.current;
    if (!request) return;
    const { environmentId, input } = request;
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      setError(gt`This environment cannot create a thread right now.`);
      return;
    }
    if (!request.created) {
      const result = await createThread({ environmentId, input });
      if (result._tag !== "Success") {
        setError(gt`Could not confirm thread creation. Retry to check the same thread.`);
        return;
      }
      request.created = true;
    }
    if (await saveOverride({ environmentId, threadId: input.threadId })) {
      pending.current = null;
      setPendingCreation(false);
    }
  }

  return {
    manualSaving: saving,
    manualError: error,
    clearManualError: () => setError(null),
    manualCreationPending: pendingCreation,
    setManualThreadOverride: (ref: ThreadRef, reason?: string) =>
      run(() => saveOverride(ref, reason)),
    clearManualThreadOverride: () => run(() => saveOverride()),
    createManualThread: (project: EnvironmentProject, settings: NewDispatcherSettings) =>
      run(async () => {
        if (pending.current) {
          await finishCreation();
          return;
        }
        const metadata = makeTurnCommandMetadata();
        pending.current = {
          environmentId: project.environmentId,
          input: {
            ...settings,
            commandId: CommandId.make(metadata.commandId),
            createdAt: metadata.createdAt,
            threadId: ThreadId.make(metadata.threadId),
            projectId: project.id,
            title: gt`New thread`,
            creationSource: "mobile",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
          },
          created: false,
        };
        setPendingCreation(true);
        await finishCreation();
      }),
    retryManualThreadCreation: () => run(finishCreation),
  };
}
