import type { EnvironmentId } from "@t3tools/contracts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useGT } from "gt-react-native";
import { use, type ReactNode } from "react";
import { Modal, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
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
import { useSheetScrollReturn } from "./useSheetScrollReturn";

export function OrchestratorMessageSheet(props: {
  readonly markdown: string;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly subtitle?: string | undefined;
  readonly footer?: ReactNode;
  readonly originalMessage?: string | undefined;
  readonly fullScreen?: boolean;
  readonly onDismiss?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const styles = useMarkdownPreviewStyles();
  const { environmentId } = props;
  const openThread = useOpenThreadLink(environmentId);
  const openDirectThread = use(OrchestratorThreadLinkContext);
  const scroll = useSheetScrollReturn();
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
          <ScreenScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ flexGrow: 1, padding: 16 }}
            contentOffset={scroll.contentOffset}
            onScroll={scroll.onScroll}
            scrollEventThrottle={16}
          >
            {props.originalMessage !== undefined ? (
              <View className="mb-4 gap-2">
                <Text accessibilityRole="header" className="font-t3-semibold text-foreground">
                  {gt`Original message`}
                </Text>
                <Text selectable className="text-foreground">
                  {props.originalMessage || gt`Attachments without a message`}
                </Text>
              </View>
            ) : null}
            <SelectableMarkdownText
              markdown={props.markdown}
              textStyle={styles.nativeTextStyle}
              onLinkPress={openLink}
            />
          </ScreenScrollView>
          {props.footer}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
