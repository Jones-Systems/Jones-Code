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
import { useScaledTextRole } from "../../features/settings/appearance/useScaledTextRole";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { normalizeNativeMarkdownUrl } from "../../lib/markdownLinks";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveThreadLink } from "../../state/entities";
import { OrchestratorThreadLinkContext } from "./directThreadNavigation";
import { RequestIdentityCue } from "./RequestCardHeading";
import { originalRequestText, type RequestIdentity } from "./requestIdentity";
import { useSheetScrollReturn } from "./useSheetScrollReturn";

export function OrchestratorMessageSheet(props: {
  readonly markdown: string;
  readonly routingDetails?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly subtitle?: string | undefined;
  readonly footer?: ReactNode;
  readonly originalMessage?: string | undefined;
  readonly fullScreen?: boolean;
  readonly onDismiss?: (() => void) | undefined;
  readonly original?: RequestIdentity;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const styles = useMarkdownPreviewStyles();
  const { environmentId } = props;
  const openThread = useOpenThreadLink(environmentId);
  const openDirectThread = use(OrchestratorThreadLinkContext);
  const scroll = useSheetScrollReturn();
  const [originalOpen, setOriginalOpen] = useState(false);
  const { original } = props;
  const originalLabel = gt`Original request`;
  const titleText = useScaledTextRole("title");
  const subtitleText = useScaledTextRole("footnote");
  const bodyText = useScaledTextRole("body");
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
      presentationStyle={props.fullScreen ? "fullScreen" : "pageSheet"}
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
                className="font-t3-semibold text-foreground"
                style={titleText}
              >
                {props.title}
              </Text>
              {props.subtitle ? (
                <Text className="text-foreground-muted" style={subtitleText} numberOfLines={2}>
                  {props.subtitle}
                </Text>
              ) : null}
            </View>
            <Button label={gt`Close`} size="compact" onPress={props.onClose} />
          </View>
          {original ? (
            <View className="px-4 pb-2">
              <RequestIdentityCue identity={original} style={bodyText} />
            </View>
          ) : null}
          <ScreenScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ flexGrow: 1, padding: 16, gap: 16 }}
            contentOffset={scroll.contentOffset}
            onScroll={scroll.onScroll}
            scrollEventThrottle={16}
          >
            {props.originalMessage !== undefined ? (
              <View className="mb-4 gap-2">
                <Text
                  accessibilityRole="header"
                  className="font-t3-semibold text-foreground"
                  style={bodyText}
                >
                  {gt`Original message`}
                </Text>
                <Text selectable className="text-foreground" style={bodyText}>
                  {props.originalMessage || gt`Attachments without a message`}
                </Text>
              </View>
            ) : null}
            <SelectableMarkdownText
              markdown={props.markdown}
              textStyle={styles.nativeTextStyle}
              onLinkPress={openLink}
            />
            {props.routingDetails ? (
              <SelectableMarkdownText
                markdown={props.routingDetails}
                textStyle={styles.nativeTextStyle}
                onLinkPress={openLink}
              />
            ) : null}
            {original ? (
              <View className="gap-2">
                <View className="h-px bg-foreground-muted" />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={originalLabel}
                  accessibilityState={{ expanded: originalOpen }}
                  className="min-h-11 flex-row items-center justify-between gap-3 active:opacity-70"
                  onPress={() => setOriginalOpen((open) => !open)}
                >
                  <Text className="flex-1 font-t3-semibold text-foreground" style={bodyText}>
                    {originalLabel}
                  </Text>
                  <SymbolView
                    name={originalOpen ? "chevron.up" : "chevron.down"}
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
                {originalOpen ? <OriginalRequestBody original={original} /> : null}
              </View>
            ) : null}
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
  const bodyText = useScaledTextRole("body");
  const attachmentText = useScaledTextRole("footnote");
  const names =
    original.availability === "unavailable" ? [] : original.attachments.map(({ name }) => name);
  return (
    <View className="gap-3">
      <Text
        selectable
        style={bodyText}
        className={
          original.availability === "resolved" ? "text-foreground" : "text-foreground-muted"
        }
      >
        {originalRequestText(original, m)}
      </Text>
      {names.length > 0 ? (
        <Text selectable className="text-foreground-muted" style={attachmentText}>
          {gt`Attachments: ${{ names: names.join(", ") }}`}
        </Text>
      ) : null}
    </View>
  );
}
