import {
  flattenThemeColor,
  themeColorWithAlpha,
  type MobileThemeVariables,
} from "../../lib/mobileTheme";

export function getRoutedThreadRowSurface(
  theme: MobileThemeVariables,
  sidebarPane: boolean,
  routedAccentColor: string | null | undefined,
) {
  const surface = theme[sidebarPane ? "--color-drawer" : "--color-screen"];
  const tint = routedAccentColor
    ? themeColorWithAlpha(routedAccentColor, 0.14)
    : theme[sidebarPane ? "--color-thread-hover" : "--color-row-hover"];
  return flattenThemeColor(tint, surface);
}
