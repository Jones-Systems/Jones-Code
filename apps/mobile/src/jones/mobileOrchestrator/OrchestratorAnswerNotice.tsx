import { EnvironmentId } from "@t3tools/contracts";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useGT } from "gt-react-native";
import { use, useRef, useState } from "react";
import { Keyboard, Modal, Pressable, View, type NativeScrollEvent } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { ThreadSwipeable } from "../../features/home/thread-swipe-actions";
import { useOpenThreadLink } from "../../features/threads/useOpenThreadLink";
import { normalizeNativeMarkdownUrl } from "../../lib/markdownLinks";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveThreadLink } from "../../state/entities";
import { answerNoticeKey, type AnswerNotice } from "./answerNotices";
import { OrchestratorThreadLinkContext } from "./directThreadNavigation";

const noop = () => {};
type ScrollOffset = NativeScrollEvent["contentOffset"];

export function OrchestratorAnswerNotice(props: {
  readonly answer: AnswerNotice;
  readonly onDismiss: () => void;
  readonly composerVisible?: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState(0);
  const { colors } = useControlTheme();
  const { answer, onDismiss } = props;
  const dismissLabel = gt("Dismiss answer");
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <ThreadSwipeable
        threadKey={`orchestrator-answer:${answerNoticeKey(answer)}`}
        threadTitle={answer.title}
        backgroundColor={colors["--color-screen"]}
        fullSwipeWidth={width}
        fullSwipeAction="primary"
        onDelete={noop}
        secondaryAction={null}
        primaryAction={{
          label: gt("Dismiss"),
          accessibilityLabel: dismissLabel,
          icon: "xmark",
          onPress: onDismiss,
        }}
      >
        {(closeSwipe) => (
          <View className="flex-row items-start gap-2 rounded-2xl bg-grouped-card p-3">
            <Pressable
              accessibilityRole="button"
              accessibilityHint={gt("Open the full answer")}
              className="min-w-0 flex-1 gap-1"
              onPress={() => {
                closeSwipe();
                Keyboard.dismiss();
                setOpen(true);
              }}
            >
              <Text
                accessibilityLiveRegion="polite"
                className="font-t3-medium text-foreground"
                numberOfLines={1}
              >
                {gt("Answer · {title}", { title: answer.title })}
              </Text>
              {answer.preview !== answer.title ? (
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {answer.preview}
                </Text>
              ) : null}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={dismissLabel}
              hitSlop={10}
              className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
              onPress={onDismiss}
            >
              <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
            </Pressable>
          </View>
        )}
      </ThreadSwipeable>
      {open ? (
        <AnswerSheet
          answer={answer}
          visible={props.composerVisible !== false}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}

function AnswerSheet(props: {
  readonly answer: AnswerNotice;
  readonly visible: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { colors } = useControlTheme();
  const styles = useMarkdownPreviewStyles();
  const environmentId = EnvironmentId.make(props.answer.environmentId);
  const openThread = useOpenThreadLink(environmentId);
  const openDirectThread = use(OrchestratorThreadLinkContext);
  const scrollOffset = useRef<ScrollOffset | undefined>(undefined);
  const [returnOffset, setReturnOffset] = useState<ScrollOffset | undefined>(undefined);
  function openLink(href: string) {
    const link = parseThreadLinkHref(href);
    if (link) {
      const target = resolveThreadLink(
        (atom) => appAtomRegistry.get(atom),
        link,
        environmentId,
      ) ?? { environmentId: link.environmentId ?? environmentId, threadId: link.threadId };
      // The native sheet is hidden while the thread covers Home and remounts its scroll on return.
      if (openDirectThread) setReturnOffset(scrollOffset.current);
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
    >
      <SafeAreaProvider style={{ flex: 1 }}>
        <SafeAreaView className="flex-1 bg-screen">
          <View className="flex-row items-center justify-between gap-3 px-4 py-3">
            <Text
              accessibilityRole="header"
              numberOfLines={2}
              className="min-w-0 flex-1 text-xl font-t3-semibold text-foreground"
            >
              {props.answer.title}
            </Text>
            <Button label={gt("Close")} size="compact" onPress={props.onClose} />
          </View>
          <ScreenScrollView
            className="flex-1 bg-screen"
            contentContainerStyle={{ padding: 16 }}
            contentOffset={returnOffset}
            onScroll={(event) => {
              scrollOffset.current = event.nativeEvent.contentOffset;
            }}
            scrollEventThrottle={16}
          >
            <SelectableMarkdownText
              markdown={props.answer.markdown}
              textStyle={styles.nativeTextStyle}
              onLinkPress={openLink}
            />
          </ScreenScrollView>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
