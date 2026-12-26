import {
  AlarmClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
  UnplugIcon,
  UserRoundIcon,
} from "lucide-react";
import { AlarmClockFilledIcon } from "../../components/Icons";
import { UserExclamationIcon } from "../../components/UserExclamationIcon";
import { cn } from "~/lib/utils";
import { useThreadStatusIconStyle } from "./threadStatusIconStyle";

/**
 * The thread status icons M Jones chose over upstream's filled set. Keep them,
 * and their sizes, when a sync changes the upstream icons; Filled follows upstream.
 */
const OUTLINED_STATUS_ICONS = {
  connection: UnplugIcon,
  working: CircleDashedIcon,
  waiting: CircleDotDashedIcon,
  input: MessageCircleQuestionIcon,
  action: UserExclamationIcon,
  request: UserRoundIcon,
  approval: ShieldQuestionIcon,
  failed: CircleAlertIcon,
  done: CircleCheckIcon,
  woke: AlarmClockIcon,
} as const;

export function OutlinedStatusIcon(props: {
  icon: keyof typeof OUTLINED_STATUS_ICONS;
  /** A card's status line; the time slot and group headings use the smaller default. */
  statusLine?: boolean | undefined;
  className?: string | undefined;
}) {
  const Icon = OUTLINED_STATUS_ICONS[props.icon];
  return (
    <Icon
      aria-hidden
      className={cn("shrink-0", props.statusLine ? "size-4" : "size-3", props.className)}
    />
  );
}

/** The alarm the snooze button shows while its thread is Woke. */
export function WokeAlarmIcon() {
  const Icon = useThreadStatusIconStyle() === "outlined" ? AlarmClockIcon : AlarmClockFilledIcon;
  return <Icon className="size-3" />;
}
