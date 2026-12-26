import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollViewBottomInset } from "../../components/ui/ScreenScrollView";
import { Toast } from "../../components/ui/Toast";
import { useEnvironments } from "../../state/environments";

interface ScopeComputer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Only a `ready` computer is written to. */
  readonly state: "ready" | "loading" | "offline";
}

interface SavedNotice {
  readonly savedCount: number;
  /** The scope when the write started: a computer that connects later still was not changed. */
  readonly computers: readonly ScopeComputer[];
}

const labelsOf = (computers: readonly ScopeComputer[]) =>
  computers.map((computer) => computer.label).join(", ");

/** Every computer the Settings scope names, including those a write skips. */
function useScopeComputers(scope: {
  readonly selectedIds: ReadonlySet<EnvironmentId> | null;
  /** The selected project's checkouts, or null for all projects. */
  readonly members: readonly { readonly environmentId: EnvironmentId }[] | null;
  readonly targets: readonly { readonly environmentId: EnvironmentId }[];
}): readonly ScopeComputer[] {
  const { environments } = useEnvironments();
  const { selectedIds, members, targets } = scope;
  return environments
    .filter(
      ({ environmentId }) =>
        (selectedIds === null || selectedIds.has(environmentId)) &&
        (members === null || members.some((member) => member.environmentId === environmentId)),
    )
    .map(({ environmentId, label, connection }) => ({
      environmentId,
      label,
      state: targets.some((target) => target.environmentId === environmentId)
        ? "ready"
        : connection.phase === "connected"
          ? "loading"
          : "offline",
    }));
}

function useSavedMessage() {
  const gt = useGT();
  return (notice: SavedNotice, current: readonly ScopeComputer[]) => {
    const skipped = notice.computers.filter((computer) => computer.state !== "ready");
    const isOffline = (computer: ScopeComputer) =>
      computer.state === "offline" &&
      !current.some(
        ({ environmentId, state }) =>
          environmentId === computer.environmentId && state !== "offline",
      );
    const offline = skipped.filter(isOffline);
    const late = skipped.filter((computer) => !isOffline(computer));
    const sentences = [
      gt`Saved on ${{ saved: notice.savedCount }} of ${{ total: notice.computers.length }} computers.`,
    ];
    if (offline.length > 0) {
      sentences.push(
        gt`${plural(
          { count: offline.length },
          {
            one: part`${{ names: labelsOf(offline) }} is offline and wasn’t changed.`,
            other: part`${{ names: labelsOf(offline) }} are offline and weren’t changed.`,
          },
        )}`,
      );
    }
    if (late.length > 0) {
      sentences.push(
        gt`${plural(
          { count: late.length },
          {
            one: part`${{ names: labelsOf(late) }} wasn’t ready and wasn’t changed.`,
            other: part`${{ names: labelsOf(late) }} weren’t ready and weren’t changed.`,
          },
        )}`,
      );
    }
    return sentences.join(" ");
  };
}

/**
 * A Settings write reaches only the scope's connected, loaded computers, and nothing is kept for
 * the others. This says which ones a page's writes skip: `scopeNotice` before a save, and
 * `savedNotice` after one. Both are null while every computer in scope is ready.
 */
export function useSkippedComputers(scope: Parameters<typeof useScopeComputers>[0]) {
  const computers = useScopeComputers(scope);
  const savedMessage = useSavedMessage();
  const [saved, setSaved] = useState<SavedNotice | null>(null);
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records whether the page is still there to show a save that finishes after it closed
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Call as a write starts; the returned function reports how many computers it saved on. */
  const startSave = () => {
    setSaved(null);
    return (savedCount: number) => {
      // Failed writes have their own alert; with nothing saved there is no save to report.
      if (savedCount === 0 || computers.every((computer) => computer.state === "ready")) return;
      const notice = { savedCount, computers };
      if (mounted.current) setSaved(notice);
      // Branch naming drafts save as their page closes, so the page cannot show the result.
      else Dialog.alert(savedMessage(notice, computers));
    };
  };

  return {
    startSave,
    scopeNotice: <SkippedComputersNotice computers={computers} />,
    savedNotice:
      saved === null ? null : (
        <SavedNoticeToast
          message={savedMessage(saved, computers)}
          onDismiss={() => setSaved(null)}
        />
      ),
  };
}

function SkippedComputersNotice({ computers }: { readonly computers: readonly ScopeComputer[] }) {
  const gt = useGT();
  const offline = computers.filter((computer) => computer.state === "offline");
  const loading = computers.filter((computer) => computer.state === "loading");
  if (offline.length + loading.length === 0) return null;
  const parts = [
    gt`${{ connected: computers.length - offline.length }} of ${{ total: computers.length }} computers connected`,
  ];
  if (offline.length > 0) {
    parts.push(
      gt`${plural(
        { count: offline.length },
        {
          one: part`${{ names: labelsOf(offline) }} is offline and won’t be changed`,
          other: part`${{ names: labelsOf(offline) }} are offline and won’t be changed`,
        },
      )}`,
    );
  }
  if (loading.length > 0) {
    parts.push(
      gt`${plural(
        { count: loading.length },
        {
          one: part`${{ names: labelsOf(loading) }} is still loading and won’t be changed`,
          other: part`${{ names: labelsOf(loading) }} are still loading and won’t be changed`,
        },
      )}`,
    );
  }
  return (
    <Text
      accessibilityLiveRegion="polite"
      className="px-2 text-sm text-foreground-muted android:px-4"
    >
      {parts.join(" · ")}
    </Text>
  );
}

function SavedNoticeToast(props: { readonly message: string; readonly onDismiss: () => void }) {
  const insets = useSafeAreaInsets();
  const bottomInset = use(ScreenScrollViewBottomInset);
  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-x-6 z-50"
      style={{ bottom: insets.bottom + bottomInset + 12 }}
    >
      <Toast message={props.message} tone="warning" onDismiss={props.onDismiss} />
    </View>
  );
}
