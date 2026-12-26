import { StackActions, useNavigation } from "@react-navigation/native";
import {
  MAIN_ACTION_LABELS,
  mainRowDetail,
  mainsCheckedLabel,
  mainsHeading,
  type MainAction,
  type MainRow,
} from "@t3tools/client-runtime/jones/mains";
import { useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { PullRequestGlyph } from "../../features/pull-requests/pullRequestGlyphs";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { ORCHESTRATOR_DIRECT_THREAD_ROUTE } from "./directThreadNavigation";
import { useMains } from "./useMains";

const stateIcons = {
  red: { name: "xmark.circle", tint: "accent-danger-foreground" },
  unknown: { name: "questionmark.circle.fill", tint: "accent-icon-muted" },
  green: { name: "checkmark.circle", tint: "accent-adaptive-emerald-600-400" },
} as const satisfies Record<MainRow["state"], unknown>;

const actionIcons = {
  needs_you: {
    name: "exclamationmark.triangle",
    tint: "accent-warning-foreground",
    text: "text-warning-foreground",
  },
  diagnosing: { name: "magnifyingglass", tint: "accent-icon", text: "text-foreground" },
  fix_open: {
    name: PullRequestGlyph.pullRequest,
    tint: "accent-adaptive-sky-600-400",
    text: "text-adaptive-sky-600-400",
  },
  reported: {
    name: "checkmark",
    tint: "accent-icon-muted",
    text: "text-foreground-muted",
  },
} as const satisfies Record<MainAction, unknown>;

export function OrchestratorMainsSheet() {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const nowMs = useNowMinuteMs();
  const mains = useMains(nowMs);

  function open(row: MainRow) {
    if (row.threadRef) {
      // Replaces the list, so going back returns to the Composer.
      navigation.dispatch(
        StackActions.replace(
          Platform.OS === "ios" ? ORCHESTRATOR_DIRECT_THREAD_ROUTE : "ThreadInspectorFullscreen",
          row.threadRef,
        ),
      );
    } else if (row.runUrl) {
      void tryOpenWebLink(row.runUrl);
    }
  }

  return (
    <FitSheet
      header={
        <SheetHeader
          title={mains ? mainsHeading(mains, messages) : gt`Mains`}
          onClose={() => navigation.goBack()}
        />
      }
      contentContainerClassName="px-4 pt-1"
    >
      {mains ? (
        <>
          <Text className="pb-2 text-sm text-foreground-muted">
            {mainsCheckedLabel(mains, messages, nowMs)}
          </Text>
          {[...mains.red, ...mains.unknown, ...mains.green].map((row) => {
            const icon = stateIcons[row.state];
            const action = row.action && actionIcons[row.action];
            const actionLabel = row.action && messages(MAIN_ACTION_LABELS[row.action]);
            const detail = mainRowDetail(row, messages, nowMs);
            const opens = row.threadRef !== null || row.runUrl !== null;
            return (
              <Pressable
                key={row.key}
                accessibilityRole={opens ? "button" : "text"}
                accessibilityLabel={[row.name, detail, actionLabel].filter(Boolean).join(", ")}
                accessibilityHint={
                  row.threadRef
                    ? gt`Opens the thread`
                    : row.runUrl
                      ? gt`Opens the run on GitHub`
                      : undefined
                }
                disabled={!opens}
                onPress={() => open(row)}
                className="min-h-14 flex-row items-center gap-3 border-t border-border py-2 active:opacity-70"
              >
                <SymbolView name={icon.name} size={20} tintColorClassName={icon.tint} />
                <View className="min-w-0 flex-1">
                  <Text numberOfLines={1} className="font-t3-semibold text-foreground">
                    {row.name}
                  </Text>
                  <Text className="text-sm text-foreground-muted">{detail}</Text>
                </View>
                {action ? (
                  <View className="shrink-0 flex-row items-center gap-1">
                    <SymbolView name={action.name} size={14} tintColorClassName={action.tint} />
                    <Text className={cn("text-sm", action.text)}>{actionLabel}</Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </>
      ) : (
        <Text className="py-3 text-foreground-muted">{gt`No repository is being watched.`}</Text>
      )}
    </FitSheet>
  );
}
