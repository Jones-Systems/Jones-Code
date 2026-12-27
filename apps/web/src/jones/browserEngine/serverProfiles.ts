import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BUILT_IN_BROWSER_PROFILES,
  DEFAULT_BROWSER_PROFILE_ID,
  INCOGNITO_BROWSER_PROFILE_ID,
  type BrowserProfile,
} from "@t3tools/contracts/browserProfile";
import { browserProfileNameKey } from "@t3tools/contracts/jones/browserProfiles";
import type { PreviewRuntime } from "@t3tools/contracts/preview";
import { previewRuntimeFor, rendersServerTabNatively } from "~/browser/previewRuntime";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentQuery } from "~/state/query";
import { environmentServerConfigsAtom } from "~/state/server";

/** A native primary tab still has server runtime for automation. Only streamed
 * tabs can leave the default choice to the host catalog. */
export function browserOpenTarget(
  environmentId: EnvironmentId,
  desktopDefault: string,
  input: {
    url?: string | undefined;
    runtime?: PreviewRuntime | undefined;
    profileId?: string | undefined;
    profileFromOtherHost?: string | undefined;
  },
) {
  const independent = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)
    ?.environment.capabilities.previewManagedProfiles;
  // Only Incognito has the same meaning on both hosts. Keep legacy shared IDs.
  const from = input.profileFromOtherHost;
  const requested =
    input.profileId ?? (!independent || from === INCOGNITO_BROWSER_PROFILE_ID ? from : undefined);
  const runtime =
    input.runtime ??
    previewRuntimeFor(environmentId, {
      url: input.url,
      managedProfile: (requested ?? desktopDefault) !== DEFAULT_BROWSER_PROFILE_ID,
    });
  const streamDefault =
    requested === undefined &&
    runtime === "server" &&
    independent &&
    !rendersServerTabNatively(environmentId, appAtomRegistry.get(primaryEnvironmentIdAtom), {
      runtime,
    });
  return {
    ...(runtime === "server" ? { runtime } : {}),
    ...(streamDefault ? {} : { profileId: requested ?? desktopDefault }),
  };
}

/** Preserve catalog IDs and stored names when older clients have already created duplicates. */
export function profileLabels<T extends { readonly name: string }>(profiles: ReadonlyArray<T>) {
  const names = profiles.map((profile) => browserProfileNameKey(profile.name));
  const taken = new Set(names);
  return profiles.map((profile, index) => {
    const key = names[index]!;
    if (names.indexOf(key) === names.lastIndexOf(key)) return profile;
    let number = 1;
    let name: string;
    do {
      name = profile.name + " (" + number++ + ")";
    } while (taken.has(browserProfileNameKey(name)));
    taken.add(browserProfileNameKey(name));
    return { ...profile, name, nameSuffix: name.slice(profile.name.length).trim() };
  });
}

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
  const primary = useAtomValue(primaryEnvironmentIdAtom);
  const active = query.data?.profiles.filter((profile) => !profile.archived) ?? [];
  // On the primary desktop ordinary IDs open local partitions. Only dedicated
  // profiles always stream, even on that desktop.
  const native =
    environmentId && rendersServerTabNatively(environmentId, primary, { runtime: "server" });
  const choices = native
    ? [
        ...legacy,
        ...active.filter(({ id }) => id.startsWith("managed-") || id.startsWith("server-")),
      ]
    : active;
  return {
    profiles: supported
      ? choices.length
        ? profileLabels(choices)
        : BUILT_IN_BROWSER_PROFILES
      : legacy,
    refresh: supported ? query.refresh : undefined,
  };
}

export function refreshServerProfiles(environmentId: EnvironmentId) {
  if (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .previewManagedProfiles
  )
    appAtomRegistry.refresh(previewEnvironment.listProfiles({ environmentId, input: {} }));
}
