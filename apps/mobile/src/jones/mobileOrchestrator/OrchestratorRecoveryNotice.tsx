import { useGT } from "gt-react-native";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, View, type ViewStyle } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";

export interface RecoveryAction {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}

export function OrchestratorRecoveryNotice(props: {
  readonly title: string;
  readonly text: string;
  readonly copyMessage?: boolean;
  readonly detail?: string;
  readonly danger?: boolean;
  readonly heading?: ReactNode;
  readonly accentRail?: ViewStyle | undefined;
  readonly actions: ReadonlyArray<RecoveryAction>;
  readonly children?: ReactNode;
  readonly onOpen?: () => void;
  readonly dismissDisabled?: boolean;
  readonly onDismiss?: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const copyAttempt = useRef(0);
  const [copyFeedback, setCopyFeedback] = useState<{
    readonly text: string;
    readonly copied: boolean;
    readonly attempt: number;
  }>();
  const canCopy = props.copyMessage && props.text.trim().length > 0;
  async function copyMessage() {
    const text = props.text;
    const attempt = ++copyAttempt.current;
    setCopyFeedback(undefined);
    const copied = await tryCopyTextWithHaptic(text, { target: "message" });
    if (copyAttempt.current === attempt) setCopyFeedback({ text, copied, attempt });
  }
  return (
    <View className="gap-2 rounded-2xl bg-grouped-card p-3" style={props.accentRail}>
      <View className="flex-row items-start gap-2">
        <View className="min-w-0 flex-1">
          {props.heading}
          <Pressable
            accessibilityRole={props.onOpen || props.text ? "button" : undefined}
            accessibilityState={!props.onOpen && props.text ? { expanded } : undefined}
            accessibilityHint={
              props.onOpen
                ? gt`Open the clarification`
                : props.text
                  ? gt`Show or hide the full message`
                  : undefined
            }
            className="min-w-0 flex-1 gap-1"
            onPress={
              props.onOpen ?? (props.text ? () => setExpanded((current) => !current) : undefined)
            }
          >
            {props.heading ? null : (
              <Text
                accessibilityLiveRegion="polite"
                className={
                  props.danger
                    ? "font-t3-medium text-danger-foreground"
                    : "font-t3-medium text-foreground"
                }
              >
                {props.title}
              </Text>
            )}
            {props.text ? (
              <Text
                className="text-sm text-foreground-muted"
                numberOfLines={expanded ? undefined : 2}
              >
                {props.text}
              </Text>
            ) : null}
          </Pressable>
        </View>
        {props.onDismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Dismiss notice`}
            hitSlop={10}
            className="min-h-6 min-w-6 items-center justify-center active:opacity-60"
            disabled={props.dismissDisabled}
            onPress={props.onDismiss}
          >
            <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
          </Pressable>
        ) : null}
      </View>
      {props.detail ? (
        <Text
          className={
            props.danger ? "text-sm text-danger-foreground" : "text-sm text-foreground-muted"
          }
        >
          {props.detail}
        </Text>
      ) : null}
      {props.children}
      <View className="flex-row flex-wrap gap-2">
        {props.actions.map((action, index) => (
          <Button
            key={action.label}
            label={action.label}
            tone={index === 0 ? "secondary" : "text"}
            size="compact"
            disabled={action.disabled}
            onPress={action.onPress}
          />
        ))}
        {canCopy ? (
          <Button label={gt`Copy message`} tone="text" size="compact" onPress={copyMessage} />
        ) : null}
      </View>
      {canCopy && copyFeedback?.text === props.text ? (
        <Notice
          key={copyFeedback.attempt}
          message={copyFeedback.copied ? gt`Copied` : gt`Could not copy`}
          tone={copyFeedback.copied ? "default" : "danger"}
        />
      ) : null}
    </View>
  );
}
