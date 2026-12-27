import { isManagedChoice, openManagedProfile } from "~/jones/browserEngine/serverProfiles";
import { PreviewProfileError } from "@t3tools/contracts/jones/browserProfiles";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_BROWSER_PROFILE_ID } from "@t3tools/contracts/browserProfile";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  PreviewAppearancePreference,
  PreviewOpenInput,
  PreviewRuntime,
  PreviewSessionSnapshot,
  PreviewViewportSetting,
  PreviewZoomFactor,
} from "@t3tools/contracts/preview";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { resolveBrowserDefaults } from "~/browser/browserDefaults";
import { BrowserSettingsReadError, isBrowserSettingsReadError } from "~/browser/openFileInPreview";
import { previewRuntimeFor } from "~/browser/previewRuntime";
import { applyPreviewServerSnapshot, rememberPreviewUrl } from "~/previewStateStore";

export type OpenPreviewSessionError = BrowserSettingsReadError | PreviewProfileError;

interface OpenPreviewSessionInput<E> {
  openPreview: (input: {
    readonly environmentId: EnvironmentId;
    readonly input: PreviewOpenInput;
  }) => Promise<AtomCommandResult<PreviewSessionSnapshot, E>>;
  threadRef: ScopedThreadRef;
  url?: string;
  viewport?: PreviewViewportSetting;
  profileId?: string;
  storeClass?: PreviewSessionSnapshot["storeClass"];
  zoomFactor?: PreviewZoomFactor;
  colorScheme?: PreviewAppearancePreference;
  runtime?: PreviewRuntime;
}

export async function openPreviewSession<E>(
  input: OpenPreviewSessionInput<E>,
): Promise<AtomCommandResult<PreviewSessionSnapshot, E | OpenPreviewSessionError>> {
  // Wait for settings hydration so new tabs cannot retain uncorrected schema defaults.
  const defaults = await resolveBrowserDefaults().catch(
    (cause: unknown) => new BrowserSettingsReadError({ cause }),
  );
  if (isBrowserSettingsReadError(defaults)) {
    return AsyncResult.failure(Cause.fail(defaults));
  }
  const profileId = input.profileId ?? defaults.profileId;
  const managed =
    input.storeClass === undefined
      ? isManagedChoice(input.threadRef.environmentId, profileId, defaults.profiles)
      : input.storeClass === "managed-chrome";
  if (managed && input.profileId === undefined)
    return AsyncResult.failure(
      Cause.fail(
        new PreviewProfileError({ message: "Choose a Managed Chrome profile explicitly." }),
      ),
    );
  const runtime = managed
    ? "server"
    : (input.runtime ??
      previewRuntimeFor(input.threadRef.environmentId, {
        url: input.url,
        managedProfile: profileId !== DEFAULT_BROWSER_PROFILE_ID,
      }));
  const open = managed ? openManagedProfile : input.openPreview;
  const result = await open({
    environmentId: input.threadRef.environmentId,
    input: {
      threadId: input.threadRef.threadId,
      ...(input.url === undefined ? {} : { url: input.url }),
      viewport: input.viewport ?? defaults.viewport,
      profileId,
      ...(runtime === undefined || runtime === "desktop"
        ? {}
        : {
            runtime,
            zoomFactor: input.zoomFactor ?? defaults.zoomFactor,
            colorScheme: input.colorScheme ?? defaults.appearance,
          }),
    },
  });
  if (result._tag === "Failure") {
    return result;
  }
  const snapshot = result.value;
  applyPreviewServerSnapshot(input.threadRef, snapshot);
  if (input.url !== undefined) {
    rememberPreviewUrl(
      input.threadRef,
      snapshot.navStatus._tag === "Idle" ? input.url : snapshot.navStatus.url,
    );
  }
  return result;
}
