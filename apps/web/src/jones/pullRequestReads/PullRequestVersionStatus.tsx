import { useAtomValue } from "@effect/atom-react";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isJonesCodeGitHubRepository,
  JONES_CODE_REPOSITORY,
} from "@t3tools/contracts/jones/fleet-updates";
import type { PullRequestPreview } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";
import { CircleCheckIcon, CircleDashedIcon, CircleHelpIcon } from "lucide-react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { desktopUpdateStateAtom } from "../../state/desktopUpdate";
import { hostEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentPresentations } from "../../state/presentation";
import type { EnvironmentQueryView } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { resolveJonesSourceCurrency } from "../fleetUpdates/sourceCurrency";
import {
  installedSourcePair,
  readInstalledSourceAncestry,
} from "../updates/installedSourceObservation";

const buildEnvironmentIdAtom = Atom.make((get) => {
  if (window.desktopBridge === undefined) return get(primaryEnvironmentIdAtom);
  // This ID comes from the desktop app's own T3 home, even on a remote thread.
  const hostId = get(hostEnvironmentIdAtom);
  return hostId === null ? null : EnvironmentId.make(hostId);
});

const runningBuildShaAtom = Atom.make((get) => {
  if (window.desktopBridge !== undefined) {
    return AsyncResult.getOrElse(get(desktopUpdateStateAtom), () => null)?.jones?.installedSource
      ?.sha;
  }
  const environmentId = get(buildEnvironmentIdAtom);
  return environmentId === null
    ? undefined
    : get(serverEnvironment.configValueAtom(environmentId))?.environment.jonesSource?.sha;
});

const versionStatusAtom = Atom.family((mergeCommitSha: string) =>
  connectionAtomRuntime.atom((get) => {
    const environmentId = get(buildEnvironmentIdAtom);
    const installedSource = get(runningBuildShaAtom);
    if (
      environmentId === null ||
      installedSource === undefined ||
      get(environmentPresentations.connectionPhaseAtom(environmentId)) !== "connected"
    ) {
      return Effect.succeed("unknown" as const);
    }

    const targetSource = mergeCommitSha;
    const pair = installedSourcePair(
      { repository: JONES_CODE_REPOSITORY, sha: installedSource },
      { repository: JONES_CODE_REPOSITORY, sha: targetSource },
    );
    if (pair === undefined) {
      return Effect.succeed(
        resolveJonesSourceCurrency({ installedSource, targetSource }) === "current"
          ? ("included" as const)
          : ("unknown" as const),
      );
    }

    const prepared = get(environmentSession.preparedConnectionValueAtom(environmentId));
    if (prepared._tag === "None" || prepared.value.environmentId !== environmentId) {
      return Effect.succeed("unknown" as const);
    }
    // The request lives with the open card. The server retains proven ancestry between hovers.
    return readInstalledSourceAncestry(prepared.value, pair).pipe(
      Effect.provide(layerRemoteHttpClient(globalThis.fetch)),
      Effect.map((comparison) => {
        switch (resolveJonesSourceCurrency({ installedSource, targetSource, comparison })) {
          case "current":
          case "ahead":
            return "included" as const;
          case "behind":
          case "diverged":
            return "excluded" as const;
          case "unknown":
            return "unknown" as const;
        }
      }),
    );
  }),
);

const statusPresentation = {
  included: { Icon: CircleCheckIcon, label: msg("In your version") },
  excluded: { Icon: CircleDashedIcon, label: msg("Not in your version yet") },
  checking: { Icon: CircleDashedIcon, label: msg("Checking your version…") },
  unknown: { Icon: CircleHelpIcon, label: msg("Can't tell if it's in your version") },
};

function VersionLine({ status }: { readonly status: keyof typeof statusPresentation }) {
  const resolve = useMessages();
  const { Icon, label } = statusPresentation[status];
  return (
    <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
      <Icon
        aria-hidden
        className={status === "included" ? "size-3 shrink-0 text-success" : "size-3 shrink-0"}
      />
      {resolve(label)}
    </div>
  );
}

function CompareVersion({ mergeCommitSha }: { readonly mergeCommitSha: string }) {
  const result = useAtomValue(versionStatusAtom(mergeCommitSha));
  return (
    <VersionLine
      status={result.waiting ? "checking" : result._tag === "Success" ? result.value : "unknown"}
    />
  );
}

export function PullRequestVersionStatus({
  open,
  card,
  preview,
}: {
  readonly open: boolean;
  readonly card: Pick<PullRequestPreview, "state" | "url" | "repository"> & {
    readonly isDraft?: boolean | undefined;
  };
  readonly preview: Pick<EnvironmentQueryView<PullRequestPreview>, "data" | "isPending">;
}) {
  if (
    !open ||
    card.state !== "merged" ||
    card.isDraft === true ||
    !URL.canParse(card.url) ||
    !isJonesCodeGitHubRepository(card.repository, new URL(card.url).hostname)
  ) {
    return null;
  }

  const mergeCommitSha = preview.data?.mergeCommitSha;
  return mergeCommitSha === undefined ? (
    <VersionLine status={preview.isPending ? "checking" : "unknown"} />
  ) : (
    <CompareVersion mergeCommitSha={mergeCommitSha} />
  );
}
