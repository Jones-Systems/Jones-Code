import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  DispatcherSlotError,
  type DispatcherRotateInput,
  type DispatcherSlotState,
} from "@t3tools/contracts/jones/dispatcher";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useRef, useState } from "react";

import { randomUUID } from "../../lib/utils";
import type { DispatcherHost } from "./model";
import { readObservedDispatcherSlot, useRotateDispatcher } from "./useDispatcherHosts";

export type Rotation = {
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
  // An unconfirmed rotation holds only its own host; other hosts stay rotatable.
  const [retries, setRetries] = useState<ReadonlyMap<EnvironmentId, Rotation>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);

  const updateRetry = (environmentId: EnvironmentId, request: Rotation | null) =>
    setRetries((current) => {
      if (request === null && !current.has(environmentId)) return current;
      const next = new Map(current);
      if (request === null) next.delete(environmentId);
      else next.set(environmentId, request);
      return next;
    });

  async function submit(request: Rotation) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    let opened: ScopedThreadRef | undefined;
    const markUnconfirmed = () => updateRetry(request.environmentId, request);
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
        const value = outcome.result.value;
        const { threadId } = outcome.result.value.binding;
        updateRetry(request.environmentId, null);
        // An idempotent replay returns the original result; if the slot has since moved on,
        // that thread is no longer the Dispatcher and must not be opened.
        const observed = readObservedDispatcherSlot(request.environmentId);
        if (observed === undefined || observed.revision <= value.revision) {
          setReceipt({ environmentId: request.environmentId, slot: value });
          opened = { environmentId: request.environmentId, threadId };
        }
      } else {
        const failure =
          outcome.result._tag === "Failure" ? squashAtomCommandFailure(outcome.result) : undefined;
        if (isSlotError(failure) && failure.code !== "storage_unavailable") {
          updateRetry(request.environmentId, null);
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
    /** Unconfirmed rotations, at most one per host. */
    retries: [...retries.values()],
    retryFor: (environmentId: EnvironmentId | undefined) =>
      environmentId === undefined ? undefined : retries.get(environmentId),
    unconfirmedMessage: (rotation: Rotation) =>
      gt`Rotation on ${{ host: rotation.hostLabel }} is unconfirmed. Retry the same request.`,
    busy,
    error,
    retryRequest: (environmentId: EnvironmentId) => {
      const request = retries.get(environmentId);
      if (request) void submit(request);
    },
    /** Stops offering the replay. The host's slot, once observed, shows whether it applied. */
    dismissRetry: (environmentId: EnvironmentId) => updateRetry(environmentId, null),
    start: (host: DispatcherHost, slot: DispatcherSlotState) => {
      if (!host.canRotate || retries.has(host.environmentId)) return;
      void submit({
        environmentId: host.environmentId,
        hostLabel: host.label,
        input: { expectedRevision: slot.revision, clientRequestId: randomUUID() },
      });
    },
  };
}
