import { DEFAULT_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { getMessages, msg } from "gt-react";
import { toastManager } from "~/components/ui/toast";
import * as Schema from "effect/Schema";

import { serverProfileSelection } from "~/jones/browserEngine/serverProfiles";
import { resolveBrowserDefaults } from "~/browser/browserDefaults";
import { isWebUrl, resolveBrowserLinkTargetPreference } from "~/browser/browserLinkTarget";
import type { OpenPreviewMutation } from "~/browser/openFileInPreview";
import { isPreviewAvailableFor, previewRuntimeFor } from "~/browser/previewRuntime";
import { recordVisitForThread } from "~/browserHistoryStore";
import { applyPreviewServerSnapshot } from "~/previewStateStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { startPanelOpen, useRightPanelStore } from "~/rightPanelStore";

const terminalLinkErrorContext = {
  environmentId: Schema.String,
  threadId: Schema.String,
  targetOrigin: Schema.String,
  cause: Schema.Defect(),
};

export class TerminalLinkPreviewOpenError extends Schema.TaggedError<TerminalLinkPreviewOpenError>()(
  "TerminalLinkPreviewOpenError",
  terminalLinkErrorContext,
) {
  override get message(): string {
    return `Failed to open terminal link ${this.targetOrigin} in preview for thread ${this.threadId}.`;
  }
}

interface OpenTerminalLinkInPreviewInput<E> {
  readonly url: string;
  readonly threadRef: ScopedThreadRef;
  readonly openPreview: OpenPreviewMutation<E>;
  readonly fallbackToBrowser: () => void;
  readonly forceBrowser: boolean;
}

export async function openTerminalLinkInPreview<E>(
  input: OpenTerminalLinkInPreviewInput<E>,
): Promise<void> {
  const openPanel = startPanelOpen();
  const supportsPreview =
    !input.forceBrowser &&
    isWebUrl(input.url) &&
    isPreviewAvailableFor(input.threadRef.environmentId) &&
    input.threadRef.threadId.length > 0 &&
    (await resolveBrowserLinkTargetPreference()) === "app";

  if (!supportsPreview) {
    input.fallbackToBrowser();
    return;
  }

  const errorContext = {
    environmentId: input.threadRef.environmentId,
    threadId: input.threadRef.threadId,
    targetOrigin: new URL(input.url).origin,
  };

  const defaults = await resolveBrowserDefaults();
  const profileId = defaults.profileId;
  const runtime = previewRuntimeFor(input.threadRef.environmentId, {
    url: input.url,
    managedProfile: profileId !== DEFAULT_BROWSER_PROFILE_ID,
  });
  const result = await input.openPreview({
    environmentId: input.threadRef.environmentId,
    input: {
      threadId: input.threadRef.threadId,
      url: input.url,
      viewport: defaults.viewport,
      ...serverProfileSelection(input.threadRef.environmentId, runtime, undefined, profileId),
      ...(runtime === undefined
        ? {}
        : { runtime, zoomFactor: defaults.zoomFactor, colorScheme: defaults.appearance }),
    },
  });
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) {
      return;
    }
    console.error(
      new TerminalLinkPreviewOpenError({
        ...errorContext,
        cause: result.cause,
      }),
    );
    if (
      runtime === "server" &&
      input.threadRef.environmentId !== appAtomRegistry.get(primaryEnvironmentIdAtom)
    ) {
      const messages = await getMessages();
      toastManager.add({
        type: "error",
        title: messages(msg("Could not open the link in the environment’s browser.")),
      });
    } else input.fallbackToBrowser();
    return;
  }
  recordVisitForThread(input.threadRef, input.url);
  applyPreviewServerSnapshot(input.threadRef, result.value);
  openPanel(() => useRightPanelStore.getState().openBrowser(input.threadRef, result.value.tabId));
}
