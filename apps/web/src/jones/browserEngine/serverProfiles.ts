import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BUILT_IN_BROWSER_PROFILES, type BrowserProfile } from "@t3tools/contracts/browserProfile";
import { browserProfileNameKey } from "@t3tools/contracts/jones/browserProfiles";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentQuery } from "~/state/query";
import { environmentServerConfigsAtom } from "~/state/server";

/** Leaving the profile out lets the host apply its default at open time, even after another client edits it. */
export function serverProfileSelection(
  environmentId: EnvironmentId,
  runtime: string | undefined,
  explicit: string | undefined,
  legacy: string,
) {
  if (
    explicit === undefined &&
    runtime === "server" &&
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .previewManagedProfiles
  )
    return {};
  return { profileId: explicit ?? legacy };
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
  const active = query.data?.profiles.filter((profile) => !profile.archived);
  return {
    profiles: supported
      ? active?.length
        ? profileLabels(active)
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
