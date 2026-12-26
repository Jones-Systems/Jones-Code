import type {
  UiVariationEntry,
  UiVariationId,
  UiVariationsSnapshot,
} from "@t3tools/contracts/jones/uiVariations";
import { useGT } from "gt-react";
import type { MutableRefObject } from "react";
import { useEffect, useRef, useState } from "react";
import {
  canRemoveUiVariations,
  loadUiVariations,
  openUiVariationsFolder,
  removeUiVariation,
  selectUiVariation,
  subscribeUiVariationsChange,
  type UiVariationsTransport,
} from "./client";
import {
  forgetSeenUiVariation,
  hasUnseenUiVariationUpdate,
  markUiVariationSeen,
  readSeenUiVariations,
  subscribeSeenUiVariations,
} from "./seenState";

export interface UseUiVariationsResult {
  readonly loading: boolean;
  readonly transport: UiVariationsTransport;
  readonly snapshot: UiVariationsSnapshot | null;
  readonly selectingId: UiVariationId | "default" | null;
  readonly removingId: UiVariationId | null;
  readonly canRemove: boolean;
  readonly error: string | null;
  readonly isUnseenUpdate: (entry: UiVariationEntry) => boolean;
  readonly refresh: () => Promise<void>;
  readonly select: (variationId: UiVariationId | null) => Promise<void>;
  readonly remove: (variationId: UiVariationId) => Promise<void>;
  readonly openFolder: () => Promise<void>;
}

function recordInitialActiveSeen(
  nextSnapshot: UiVariationsSnapshot | null,
  recordedActiveIdRef: MutableRefObject<UiVariationId | null>,
): void {
  const activeId = nextSnapshot?.activeVariationId ?? null;
  if (activeId === null) {
    recordedActiveIdRef.current = null;
    return;
  }
  if (recordedActiveIdRef.current === activeId) return;
  const activeEntry = nextSnapshot?.variations.find((entry) => entry.id === activeId);
  if (activeEntry) {
    recordedActiveIdRef.current = activeId;
    const loaded = nextSnapshot?.activeVariationUpdatedAt;
    if (loaded !== null) markUiVariationSeen(activeEntry.id, loaded ?? activeEntry.updatedAt);
  }
}

export function useUiVariations(): UseUiVariationsResult {
  const gt = useGT();
  const [loading, setLoading] = useState(true);
  const [transport, setTransport] = useState<UiVariationsTransport>("unsupported");
  const [snapshot, setSnapshot] = useState<UiVariationsSnapshot | null>(null);
  const [selectingId, setSelectingId] = useState<UiVariationId | "default" | null>(null);
  const [removingId, setRemovingId] = useState<UiVariationId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seenMap, setSeenMap] = useState<Readonly<Record<string, string>>>(() =>
    readSeenUiVariations(),
  );
  const recordedActiveIdRef = useRef<UiVariationId | null>(null);

  const loadErrorFallback = gt`Could not load UI variations.`;

  const refresh = async () => {
    setError(null);
    try {
      const result = await loadUiVariations();
      setTransport(result.transport);
      setSnapshot(result.snapshot);
      recordInitialActiveSeen(result.snapshot, recordedActiveIdRef);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : loadErrorFallback);
    }
    setLoading(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial variations snapshot and subscribes to host folder and seen-state updates
  useEffect(() => {
    const controller = new AbortController();
    const runRefresh = () => {
      void loadUiVariations({ signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          setTransport(result.transport);
          setSnapshot(result.snapshot);
          recordInitialActiveSeen(result.snapshot, recordedActiveIdRef);
          setError(null);
        })
        .catch((cause) => {
          if (controller.signal.aborted) return;
          setError(cause instanceof Error ? cause.message : loadErrorFallback);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    };
    runRefresh();
    const unsubscribeHost = subscribeUiVariationsChange(runRefresh);
    const unsubscribeSeen = subscribeSeenUiVariations(() => {
      setSeenMap(readSeenUiVariations());
    });
    return () => {
      controller.abort();
      unsubscribeHost();
      unsubscribeSeen();
    };
  }, [loadErrorFallback]);

  const select = async (variationId: UiVariationId | null) => {
    setSelectingId(variationId ?? "default");
    setError(null);
    try {
      await selectUiVariation(variationId);
      if (variationId !== null) {
        const entry = snapshot?.variations.find((item) => item.id === variationId);
        if (entry) {
          markUiVariationSeen(entry.id, entry.updatedAt);
        }
      }
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not switch UI variation.`);
    }
    setSelectingId(null);
  };

  const remove = async (variationId: UiVariationId) => {
    setRemovingId(variationId);
    setError(null);
    try {
      const isActive = snapshot?.activeVariationId === variationId;
      await removeUiVariation(variationId, { isActive });
      forgetSeenUiVariation(variationId);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not remove UI variation.`);
    }
    setRemovingId(null);
  };

  const openFolder = async () => {
    try {
      await openUiVariationsFolder();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not open variations folder.`);
    }
  };

  const isUnseenUpdate = (entry: UiVariationEntry) => hasUnseenUiVariationUpdate(entry, seenMap);

  return {
    loading,
    transport,
    snapshot,
    selectingId,
    removingId,
    canRemove: canRemoveUiVariations(transport),
    error,
    isUnseenUpdate,
    refresh,
    select,
    remove,
    openFolder,
  };
}
