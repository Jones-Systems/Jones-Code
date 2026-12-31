import { useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BrowserProfile } from "@t3tools/contracts/browserProfile";
import {
  isManagedProfileId,
  isPreviewProfileError,
  PreviewProfileError,
} from "@t3tools/contracts/jones/browserProfiles";
import type { PreviewOpenInput, PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentQuery } from "~/state/query";
import { environmentServerConfigsAtom } from "~/state/server";

export function useBrowserProfiles(
  environmentId: EnvironmentId | null,
  legacy: ReadonlyArray<BrowserProfile>,
) {
  const supported = useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      environmentId !== null &&
      configs.get(environmentId)?.environment.capabilities.previewManagedProfiles === true,
  );
  const query = useEnvironmentQuery(
    supported && environmentId
      ? previewEnvironment.listProfiles({ environmentId, input: {} })
      : null,
  );

  const managed = supported
    ? query.data?.profiles
        .filter((profile) => !profile.archived)
        .map((profile) => ({ ...profile, unavailable: !query.data?.managedChromeAvailable }))
    : undefined;
  const ordinary = managed?.length
    ? legacy.filter(({ id }) => !managed.some((profile) => profile.id === id))
    : legacy;
  return {
    profiles: managed?.length ? [...ordinary, ...managed] : ordinary,
    refresh: supported ? query.refresh : undefined,
  };
}

// A stored ordinary profile can have any historical ID. Only the host catalog
// can override that classification. An orphaned managed choice still fails
// closed on an older host instead of turning into an ordinary partition.
export function isManagedChoice(
  environmentId: EnvironmentId,
  id: string,
  ordinary: ReadonlyArray<BrowserProfile>,
) {
  if (!isManagedProfileId(id)) return false;
  if (!ordinary.some((profile) => profile.id === id)) return true;
  if (
    !appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .previewManagedProfiles
  )
    return false;
  const query = appAtomRegistry.get(previewEnvironment.listProfiles({ environmentId, input: {} }));
  return (
    AsyncResult.getOrElse(query, () => null)?.profiles.some((profile) => profile.id === id) ?? false
  );
}

export async function openManagedProfile({
  environmentId,
  input,
}: {
  environmentId: EnvironmentId;
  input: PreviewOpenInput;
}): Promise<AtomCommandResult<PreviewSessionSnapshot, PreviewProfileError>> {
  const profileId = input.profileId;
  if (
    !isManagedProfileId(profileId) ||
    !appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .previewManagedProfiles
  )
    return AsyncResult.failure(
      Cause.fail(
        new PreviewProfileError({ message: "Managed Chrome is unavailable on this computer." }),
      ),
    );
  // A downgrade or reconnect between the check and send must never turn this into preview.open.
  const result = await runAtomCommand(
    appAtomRegistry,
    previewEnvironment.openManagedProfile,
    { environmentId, input: { ...input, profileId, runtime: "server" } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return AsyncResult.success(result.value);
  appAtomRegistry.refresh(previewEnvironment.listProfiles({ environmentId, input: {} }));
  const error = squashAtomCommandFailure(result);
  return AsyncResult.failure(
    Cause.fail(
      isPreviewProfileError(error)
        ? error
        : new PreviewProfileError({
            message: error instanceof Error ? error.message : "Unable to open Managed Chrome.",
          }),
    ),
  );
}
