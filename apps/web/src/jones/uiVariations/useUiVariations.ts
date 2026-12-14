import type { UiVariationId, UiVariationsSnapshot } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";
import {
  loadUiVariations,
  openUiVariationsFolder,
  selectUiVariation,
  subscribeUiVariationsChange,
  type UiVariationsTransport,
} from "./client";

export interface UseUiVariationsResult {
  readonly loading: boolean;
  readonly transport: UiVariationsTransport;
  readonly snapshot: UiVariationsSnapshot | null;
  readonly selectingId: UiVariationId | "default" | null;
  readonly error: string | null;
  readonly refresh: () => Promise<void>;
  readonly select: (variationId: UiVariationId | null) => Promise<void>;
  readonly openFolder: () => Promise<void>;
}

export function useUiVariations(): UseUiVariationsResult {
  const [loading, setLoading] = useState(true);
  const [transport, setTransport] = useState<UiVariationsTransport>("unsupported");
  const [snapshot, setSnapshot] = useState<UiVariationsSnapshot | null>(null);
  const [selectingId, setSelectingId] = useState<UiVariationId | "default" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const result = await loadUiVariations();
      setTransport(result.transport);
      setSnapshot(result.snapshot);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load UI variations.");
    } finally {
      setLoading(false);
    }
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial variations snapshot and subscribes to host folder updates
  useEffect(() => {
    let active = true;
    const runRefresh = () => {
      void loadUiVariations()
        .then((result) => {
          if (!active) return;
          setTransport(result.transport);
          setSnapshot(result.snapshot);
          setError(null);
        })
        .catch((cause) => {
          if (!active) return;
          setError(cause instanceof Error ? cause.message : "Could not load UI variations.");
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    };
    runRefresh();
    const unsubscribe = subscribeUiVariationsChange(runRefresh);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const select = useCallback(
    async (variationId: UiVariationId | null) => {
      setSelectingId(variationId ?? "default");
      setError(null);
      try {
        await selectUiVariation(variationId);
        await refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Could not switch UI variation.");
      } finally {
        setSelectingId(null);
      }
    },
    [refresh],
  );

  const openFolder = useCallback(async () => {
    try {
      await openUiVariationsFolder();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open variations folder.");
    }
  }, []);

  return {
    loading,
    transport,
    snapshot,
    selectingId,
    error,
    refresh,
    select,
    openFolder,
  };
}
