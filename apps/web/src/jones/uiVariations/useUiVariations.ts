import type { UiVariationId, UiVariationsSnapshot } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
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
  const gt = useGT();
  const [loading, setLoading] = useState(true);
  const [transport, setTransport] = useState<UiVariationsTransport>("unsupported");
  const [snapshot, setSnapshot] = useState<UiVariationsSnapshot | null>(null);
  const [selectingId, setSelectingId] = useState<UiVariationId | "default" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadErrorFallback = gt`Could not load UI variations.`;

  const refresh = async () => {
    setError(null);
    try {
      const result = await loadUiVariations();
      setTransport(result.transport);
      setSnapshot(result.snapshot);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : loadErrorFallback);
    }
    setLoading(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial variations snapshot and subscribes to host folder updates
  useEffect(() => {
    const controller = new AbortController();
    const runRefresh = () => {
      void loadUiVariations({ signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          setTransport(result.transport);
          setSnapshot(result.snapshot);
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
    const unsubscribe = subscribeUiVariationsChange(runRefresh);
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [loadErrorFallback]);

  const select = async (variationId: UiVariationId | null) => {
    setSelectingId(variationId ?? "default");
    setError(null);
    try {
      await selectUiVariation(variationId);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not switch UI variation.`);
    }
    setSelectingId(null);
  };

  const openFolder = async () => {
    try {
      await openUiVariationsFolder();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt`Could not open variations folder.`);
    }
  };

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
