import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View, type ViewStyle } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { DismissibleOrchestratorNotice } from "./DismissibleOrchestratorNotice";

export interface RecoveryAction {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}

export function OrchestratorRecoveryNotice(props: {
  readonly title: string;
  readonly text: string;
  /** Offers the full message for pasting elsewhere when it may not have been delivered. */
  readonly copyMessage?: boolean;
  readonly detail?: string;
  readonly danger?: boolean;
  readonly heading?: ReactNode;
  readonly accentRail?: ViewStyle | undefined;
  readonly actions: ReadonlyArray<RecoveryAction>;
  readonly children?: ReactNode;
  readonly onOpen?: () => void;
  readonly dismissal?:
    | {
        readonly noticeKey: string;
        readonly dismissLabel: string;
        readonly onDismiss: () => void;
      }
    | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState<boolean>();
  const canCopy = props.copyMessage === true && props.text.trim().length > 0;
  async function copyMessage() {
    setCopied(undefined);
    setCopied(await tryCopyTextWithHaptic(props.text, { target: "message" }));
  }
  const content = (
    <>
      <View className="min-w-0">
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
          className="min-w-0 gap-1"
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
      {props.actions.length > 0 || canCopy ? (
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
            <Button
              label={gt`Copy message`}
              tone="text"
              size="compact"
              onPress={() => void copyMessage()}
            />
          ) : null}
        </View>
      ) : null}
      {canCopy && copied !== undefined ? (
        <Notice
          message={copied ? gt`Copied` : gt`Could not copy`}
          tone={copied ? "default" : "danger"}
        />
      ) : null}
    </>
  );
  return props.dismissal ? (
    <DismissibleOrchestratorNotice
      card
      title={props.title}
      accentRail={props.accentRail}
      {...props.dismissal}
    >
      {() => <View className="min-w-0 flex-1 gap-2">{content}</View>}
    </DismissibleOrchestratorNotice>
  ) : (
    <View className="gap-2 rounded-2xl bg-grouped-card p-3" style={props.accentRail}>
      {content}
    </View>
  );
}
