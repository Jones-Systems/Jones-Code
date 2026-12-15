import { msg } from "gt-react-native";
import type { ViewStyle } from "react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { MobileThemeVariables } from "../../lib/mobileTheme";
import { getRoutedThreadRowSurface } from "../../jones/threadVisits/routedThreadRowSurface";

export const THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME = "px-5 py-2.5";
export const THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[45px] pr-5";
export const THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME = "pl-[38px] pr-3";
export const THREAD_LIST_V2_ROW_DIVIDERS = true;
export const THREAD_LIST_V2_SIDEBAR_ROW_STYLE = {
  borderRadius: 12,
  paddingHorizontal: 12,
  paddingVertical: 10,
} satisfies ViewStyle;
export const THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE = {
  borderRadius: 12,
  overflow: "hidden",
} satisfies ViewStyle;

export const THREAD_LIST_V2_GROUP_INSETS = {
  headingClassName: "pl-5",
  railClassName: "left-5",
  marginLeft: 0,
};

/** The group connector's opacity in light mode; dark mode uses 0.2 and 0.4. */
export const THREAD_LIST_V2_GROUP_RAIL_LIGHT_OPACITY = { idle: 0.2, active: 0.4 };

export const selectedThreadRowColors = {
  foregroundClassName: "text-thread-selected-foreground",
  mutedForegroundClassName: "text-thread-selected-foreground-muted",
  iconTintClassName: "accent-thread-selected-foreground",
  mutedIconTintClassName: "accent-thread-selected-foreground-muted",
};

export function getThreadListV2NewBranchMenuTitle(_branch: string, resolve: MessageResolver = m) {
  return resolve(msg("New thread on branch"));
}

export function getThreadListV2RowAppearance(
  theme: MobileThemeVariables,
  sidebarPane: boolean,
  selected: boolean,
  routedUnseen?: boolean,
  routedAccentColor?: string | null,
) {
  const backgroundColor = theme[sidebarPane ? "--color-drawer" : "--color-screen"];
  const rowSurfaceColor =
    selected && sidebarPane
      ? theme["--color-thread-selected"]
      : routedUnseen
        ? getRoutedThreadRowSurface(theme, sidebarPane, routedAccentColor)
        : backgroundColor;
  const style: ViewStyle | undefined =
    sidebarPane || routedUnseen
      ? {
          backgroundColor: rowSurfaceColor,
          ...(sidebarPane ? { borderRadius: THREAD_LIST_V2_SIDEBAR_ROW_STYLE.borderRadius } : {}),
        }
      : undefined;
  const swipeContainerStyle: ViewStyle | undefined = sidebarPane
    ? THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE
    : undefined;

  return {
    className: sidebarPane || routedUnseen ? undefined : "bg-screen",
    interactionClassName: sidebarPane ? "bg-thread-hover" : "bg-row-hover",
    interactionOpacity: selected ? 0 : 1,
    foregroundClassName: sidebarPane ? "text-drawer-foreground" : "text-foreground",
    mutedForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-muted",
    tertiaryForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-tertiary",
    mutedIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-muted",
    tertiaryIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-tertiary",
    style,
    cardStyle: sidebarPane ? { ...style, ...THREAD_LIST_V2_SIDEBAR_ROW_STYLE } : style,
    swipeContainerStyle,
    swipeBackgroundColor: backgroundColor,
    providerIconSurfaceColor: rowSurfaceColor,
  };
}
