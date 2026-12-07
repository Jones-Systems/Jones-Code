import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  DispatcherSlotError,
  type DispatcherRotateInput,
  type DispatcherSlotState,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { randomUUID } from "../../lib/utils";
import type { DispatcherHost } from "./model";
import { useRotateDispatcher } from "./useDispatcherHosts";

type Rotation = {
  readonly environmentId: EnvironmentId;
  readonly hostLabel: string;
  readonly input: DispatcherRotateInput;
};
const isSlotError = Schema.is(DispatcherSlotError);

export function useDispatcherRotation(
  onOpenThread: (ref: ScopedThreadRef) => void | Promise<void>,
) {
  const gt = useGT();
  const rotate = useRotateDispatcher();
  const [receipt, setReceipt] = useState<{
    environmentId: EnvironmentId;
    slot: DispatcherSlotState;
  } | null>(null);
  const [retry, setRetry] = useState<Rotation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  async function submit(request: Rotation) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    let opened: ScopedThreadRef | undefined;
    const markUnconfirmed = () => {
      setRetry(request);
      setError(
        gt`Rotation on ${{ host: request.hostLabel }} is unconfirmed. Retry the same request.`,
      );
    };
    const clearBusy = () => {
      running.current = false;
      setBusy(false);
    };
    try {
      const outcome = await rotate(request);
      if (outcome.kind === "unavailable") {
        setError(
          gt`${{ host: request.hostLabel }} is unavailable or cannot change its Dispatcher.`,
        );
      } else if (outcome.result._tag === "Success" && outcome.result.value.binding) {
        setRetry(null);
        setReceipt({ environmentId: request.environmentId, slot: outcome.result.value });
        opened = {
          environmentId: request.environmentId,
          threadId: outcome.result.value.binding.threadId,
        };
      } else {
        const failure =
          outcome.result._tag === "Failure" ? squashAtomCommandFailure(outcome.result) : undefined;
        if (isSlotError(failure) && failure.code !== "storage_unavailable") {
          setRetry(null);
          setError(failure.message);
        } else {
          markUnconfirmed();
        }
      }
    } catch {
      try {
        markUnconfirmed();
      } catch (reportingError) {
        clearBusy();
        throw reportingError;
      }
    }
    clearBusy();
    if (opened) await onOpenThread(opened);
  }

  return {
    receipt,
    retry,
    busy,
    error,
    retryRequest: () => {
      if (retry) void submit(retry);
    },
    start: (host: DispatcherHost, slot: DispatcherSlotState) => {
      if (!host.canRotate || retry) return;
      void submit({
        environmentId: host.environmentId,
        hostLabel: host.label,
        input: { expectedRevision: slot.revision, clientRequestId: randomUUID() },
      });
    },
  };
}
