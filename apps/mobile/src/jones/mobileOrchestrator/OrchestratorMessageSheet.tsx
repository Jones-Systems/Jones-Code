import type { EnvironmentId } from "@t3tools/contracts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useGT, useMessages } from "gt-react-native";
import { use, useState, type ReactNode } from "react";
import { Modal, Pressable, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { normalizeNativeMarkdownUrl } from "../../lib/markdownLinks";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveThreadLink } from "../../state/entities";
import { OrchestratorThreadLinkContext } from "./directThreadNavigation";
import { RequestIdentityCue } from "./RequestCardHeading";
import {
  originalRequestText,
  type OrchestratorMatchingVariant,
  type RequestIdentity,
} from "./requestIdentity";
import { useSheetScrollReturn } from "./useSheetScrollReturn";

export function OrchestratorMessageSheet(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly subtitle?: string | undefined;
  readonly footer?: ReactNode;
  readonly onDismiss?: (() => void) | undefined;
  readonly original?: RequestIdentity;
  readonly variant?: OrchestratorMatchingVariant;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const styles = useMarkdownPreviewStyles();
  const { environmentId } = props;
  const openThread = useOpenThreadLink(environmentId);
  const openDirectThread = use(OrchestratorThreadLinkContext);
  const scroll = useSheetScrollReturn();
  const [originalOpen, setOriginalOpen] = useState(false);
  const { original, variant = "inline" } = props;
  const segmented = variant === "tabs" && original !== undefined;
  const showAnswer = !segmented || !originalOpen;
  const originalLabel = gt`Original request`;
  const segments = [
    { label: gt`Answer`, original: false },
    { label: originalLabel, original: true },
  ];
  function openLink(href: string) {
    const link = parseThreadLinkHref(href);
    if (link) {
      const target = resolveThreadLink(
        (atom) => appAtomRegistry.get(atom),
        link,
        environmentId,
      ) ?? { environmentId: link.environmentId ?? environmentId, threadId: link.threadId };
      if (openDirectThread) scroll.rememberOffset();
      else props.onClose();
      openThread(target);
      return;
    }
    void tryOpenWebLink(normalizeNativeMarkdownUrl(href), "markdown-link");
  }

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      backdropColor={colors["--color-screen"]}
      onRequestClose={props.onClose}
      onDismiss={props.onDismiss}
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        <SafeAreaView style={{ flex: 1, backgroundColor: colors["--color-screen"] }}>
          <View className="flex-row items-center justify-between gap-3 px-4 py-3">
            <View className="min-w-0 flex-1 gap-1">
              <Text
                accessibilityRole="header"
                numberOfLines={2}
                className="text-xl font-t3-semibold text-foreground"
              >
                {props.title}
              </Text>
              {props.subtitle ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {props.subtitle}
                </Text>
              ) : null}
            </View>
            <Button label={gt`Close`} size="compact" onPress={props.onClose} />
          </View>
          {original ? (
            <View className="px-4 pb-2">
              <RequestIdentityCue identity={original} variant={variant} />
            </View>
          ) : null}
          {segmented ? (
            <View
              accessibilityRole="tablist"
              className="mx-4 flex-row rounded-xl bg-grouped-card p-1"
            >
              {segments.map((segment) => (
                <Pressable
                  key={segment.label}
                  accessibilityRole="tab"
                  accessibilityLabel={segment.label}
                  accessibilityState={{ selected: originalOpen === segment.original }}
                  className={
                    originalOpen === segment.original
                      ? "min-h-11 flex-1 items-center justify-center rounded-lg bg-screen px-1"
                      : "min-h-11 flex-1 items-center justify-center px-1 active:opacity-70"
                  }
                  onPress={() => setOriginalOpen(segment.original)}
                >
                  <Text
                    className={
                      originalOpen === segment.original
                        ? "text-center font-t3-semibold text-foreground"
                        : "text-center text-foreground-muted"
                    }
                  >
                    {segment.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          <ScreenScrollView
            key={showAnswer ? "answer" : "original"}
            style={{ flex: 1 }}
            contentContainerStyle={{ flexGrow: 1, padding: 16, gap: 16 }}
            contentOffset={showAnswer ? scroll.contentOffset : undefined}
            onScroll={showAnswer ? scroll.onScroll : undefined}
            scrollEventThrottle={16}
          >
            {showAnswer ? (
              <SelectableMarkdownText
                markdown={props.markdown}
                textStyle={styles.nativeTextStyle}
                onLinkPress={openLink}
              />
            ) : null}
            {original && !segmented ? (
              <View className="gap-2">
                <View className="h-px bg-foreground-muted" />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={originalLabel}
                  accessibilityState={{ expanded: originalOpen }}
                  className="min-h-11 flex-row items-center justify-between gap-3 active:opacity-70"
                  onPress={() => setOriginalOpen((open) => !open)}
                >
                  <Text className="font-t3-semibold text-foreground">{originalLabel}</Text>
                  <SymbolView
                    name={originalOpen ? "chevron.up" : "chevron.down"}
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
                {originalOpen ? <OriginalRequestBody original={original} /> : null}
              </View>
            ) : null}
            {original && !showAnswer ? <OriginalRequestBody original={original} /> : null}
          </ScreenScrollView>
          {props.footer}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

function OriginalRequestBody({ original }: { readonly original: RequestIdentity }) {
  const gt = useGT();
  const m = useMessages();
  const names =
    original.availability === "unavailable" ? [] : original.attachments.map(({ name }) => name);
  return (
    <View className="gap-3">
      <Text
        selectable
        className={
          original.availability === "resolved"
            ? "text-base text-foreground"
            : "text-base text-foreground-muted"
        }
      >
        {originalRequestText(original, m)}
      </Text>
      {names.length > 0 ? (
        <Text selectable className="text-sm text-foreground-muted">
          {gt`Attachments: ${{ names: names.join(", ") }}`}
        </Text>
      ) : null}
    </View>
  );
}
