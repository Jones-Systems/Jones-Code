import type { CreateThreadInput } from "@t3tools/client-runtime/operations";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { makeTurnCommandMetadata } from "../../lib/commandMetadata";
import { saveMobilePreferences } from "../../state/preferences";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { assignOrchestratorDraft, flushComposerDrafts } from "../../state/use-composer-drafts";
import { orchestratorDraftKey, UNASSIGNED_ORCHESTRATOR_DRAFT } from "./draft";
import type { NewDispatcherSettings } from "./NewDispatcherProjectPicker";

export function useDispatcherSelection(draftKey: string, onSelected: () => void) {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const createThread = useAtomCommand(threadEnvironment.create);
  const pending = useRef<{
    ref: ScopedThreadRef;
    input: CreateThreadInput;
    created: boolean;
  } | null>(null);
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingStage, setPendingStage] = useState<"create" | "save" | null>(null);

  async function saveDispatcher(ref: ScopedThreadRef) {
    const result = await savePreferences({
      optimistic: false,
      transform: () => ({ mobileOrchestratorTarget: ref }),
    });
    if (result._tag !== "Success") {
      setError(gt("Could not save the dispatcher."));
      return false;
    }
    if (draftKey === UNASSIGNED_ORCHESTRATOR_DRAFT) {
      assignOrchestratorDraft(draftKey, orchestratorDraftKey(ref));
      try {
        await flushComposerDrafts();
      } catch {
        setError(gt("Dispatcher selected. Could not save the dispatcher draft."));
        return false;
      }
    }
    pending.current = null;
    setPendingStage(null);
    onSelected();
    return true;
  }

  async function run(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      await action();
    } catch {
      setError(gt("Could not finish selecting the dispatcher. Try again."));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  async function finishCreation() {
    const request = pending.current;
    if (!request) return;
    if (!request.created) {
      if (!readEnvironmentScope(request.ref.environmentId, AuthOrchestrationOperateScope)) {
        setError(gt("This environment cannot create the dispatcher right now."));
        return;
      }
      const result = await createThread({
        environmentId: request.ref.environmentId,
        input: request.input,
      });
      if (result._tag !== "Success") {
        setError(gt("Could not confirm dispatcher creation. Retry to check the same thread."));
        return;
      }
      request.created = true;
      setPendingStage("save");
    }
    await saveDispatcher(request.ref);
  }

  function create(project: EnvironmentProject, settings: NewDispatcherSettings) {
    return run(async () => {
      if (!pending.current) {
        const metadata = makeTurnCommandMetadata();
        const threadId = ThreadId.make(metadata.threadId);
        pending.current = {
          ref: { environmentId: project.environmentId, threadId },
          input: {
            ...settings,
            commandId: CommandId.make(metadata.commandId),
            createdAt: metadata.createdAt,
            threadId,
            projectId: project.id,
            title: gt("Dispatcher"),
            creationSource: "mobile",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            // An idle dispatcher uses the existing project checkout.
            branch: null,
            worktreePath: null,
          },
          created: false,
        };
        setPendingStage("create");
      }
      await finishCreation();
    });
  }

  return {
    saving,
    error,
    pendingStage,
    clearError: () => setError(null),
    canClose: () => !inFlight.current,
    select: (ref: ScopedThreadRef) =>
      run(async () => {
        await saveDispatcher(ref);
      }),
    create,
    retryCreation: () => run(finishCreation),
  };
}
