import {
  UI_VARIATIONS_LIST_ROUTE,
  UI_VARIATIONS_REMOVE_ROUTE,
  UI_VARIATIONS_SELECT_ROUTE,
  UiVariationsSnapshotSchema,
  type UiVariationId,
  type UiVariationsSnapshot,
} from "@t3tools/contracts/jones/uiVariations";
import * as Schema from "effect/Schema";

const decodeSnapshot = Schema.decodeUnknownSync(UiVariationsSnapshotSchema);

export type UiVariationsTransport = "desktop" | "server" | "unsupported";

export type UiVariationsLoadResult =
  | { readonly transport: "desktop" | "server"; readonly snapshot: UiVariationsSnapshot }
  | { readonly transport: "unsupported"; readonly snapshot: null };

export async function loadUiVariations(options?: {
  readonly signal?: AbortSignal;
}): Promise<UiVariationsLoadResult> {
  const desktopBridge = window.desktopBridge?.uiVariations;
  if (desktopBridge) {
    const raw = await desktopBridge.list();
    return { transport: "desktop", snapshot: decodeSnapshot(raw) };
  }

  // In a browser served directly by Jones Code server, query the same-origin API.
  if (typeof window === "undefined" || !/^https?:$/.test(window.location.protocol)) {
    return { transport: "unsupported", snapshot: null };
  }

  try {
    const response = await fetch(UI_VARIATIONS_LIST_ROUTE, {
      credentials: "same-origin",
      cache: "no-store",
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const contentType = response.headers.get("content-type");
    if (!response.ok || !contentType?.toLowerCase().includes("application/json")) {
      return { transport: "unsupported", snapshot: null };
    }
    const raw: unknown = await response.json();
    return { transport: "server", snapshot: decodeSnapshot(raw) };
  } catch {
    return { transport: "unsupported", snapshot: null };
  }
}

export async function selectUiVariation(
  variationId: UiVariationId | null,
  options?: { readonly reload?: () => void },
): Promise<void> {
  const desktopBridge = window.desktopBridge?.uiVariations;
  if (desktopBridge) {
    await desktopBridge.select(variationId);
    return;
  }

  const response = await fetch(UI_VARIATIONS_SELECT_ROUTE, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ variationId }),
  });
  if (!response.ok) {
    let message = `Could not switch UI variation (${response.status}).`;
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === "string" && body.message.trim().length > 0) {
        message = body.message;
      }
    } catch {
      // Ignore malformed error body and fall back to status text.
    }
    throw new Error(message);
  }
  (options?.reload ?? (() => window.location.reload()))();
}

export function canRemoveUiVariations(transport: UiVariationsTransport): boolean {
  if (transport === "desktop") {
    return typeof window.desktopBridge?.uiVariations?.remove === "function";
  }
  return transport === "server";
}

export async function removeUiVariation(
  variationId: UiVariationId,
  options?: { readonly isActive?: boolean; readonly reload?: () => void },
): Promise<void> {
  const desktopBridge = window.desktopBridge?.uiVariations;
  if (desktopBridge) {
    if (typeof desktopBridge.remove !== "function") {
      throw new Error(
        "This running Jones Code desktop host does not support removing UI variations yet.",
      );
    }
    await desktopBridge.remove(variationId);
    return;
  }

  const response = await fetch(UI_VARIATIONS_REMOVE_ROUTE, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ variationId }),
  });
  if (!response.ok) {
    let message = `Could not remove UI variation (${response.status}).`;
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === "string" && body.message.trim().length > 0) {
        message = body.message;
      }
    } catch {
      // Ignore malformed error body and fall back to status text.
    }
    throw new Error(message);
  }
  if (options?.isActive) {
    (options.reload ?? (() => window.location.reload()))();
  }
}

export async function openUiVariationsFolder(): Promise<void> {
  await window.desktopBridge?.uiVariations?.openFolder();
}

export function subscribeUiVariationsChange(listener: () => void): () => void {
  const unsubscribe = window.desktopBridge?.uiVariations?.onChange?.(listener);
  return unsubscribe ?? (() => {});
}
