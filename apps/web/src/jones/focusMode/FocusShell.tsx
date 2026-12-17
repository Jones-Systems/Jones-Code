import * as Schema from "effect/Schema";
import {
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";

import {
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMinimumWidth,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "../../components/threadSidebarWidth";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { getLocalStorageItem } from "../../hooks/useLocalStorage";
import { cn, isMacPlatform } from "../../lib/utils";
import { useFocusGutterPopoutBridge } from "../popoutThreads/focusGutterPopoutBridge";
import { PopoutGutterSlot } from "../popoutThreads/PopoutGutterSlot";
import {
  FocusModeLayoutContext,
  type FocusModeLayoutContextValue,
  type FocusRightPanelPlacement,
} from "./FocusModeLayoutContext";
import { useFocusDisplayInfo } from "./focusDisplayBridge";
import { useFocusModePreferences } from "./focusModePreferences";
import {
  resolveFocusModeWanted,
  setActiveFocusArrangement,
  useFocusModeSessionStore,
} from "./focusModeSession";
import { useMainWorkspaceInsets } from "./mainWorkspaceInsets";
import { fullWidthLayout, resolveFocusArrangement, resolveFocusLayout } from "./resolveFocusLayout";
import { useFullscreenFocusState } from "./useFullscreenFocusState";
import "./focusShell.css";

function subscribeToViewportWidth(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function readViewportWidth(): number {
  return window.innerWidth;
}

function readSavedSidebarWidth(): number {
  try {
    return resolveInitialThreadSidebarWidth(
      getLocalStorageItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, Schema.Finite),
    );
  } catch {
    return resolveInitialThreadSidebarWidth(null);
  }
}

export interface FocusShellProps {
  readonly children: ReactNode;
}

/**
 * Wraps the app shell. Inactive it is `display: contents` so toggling never remounts the app.
 * Active it uses a three-track (centered) or two-track (left-aligned) grid with no `transform`,
 * `filter`, or `contain`; the right panel spans into the right gutter, unmounting its pop-out.
 */
export function FocusShell({ children }: FocusShellProps) {
  useFullscreenFocusState();
  const preferences = useFocusModePreferences();
  const displayInfo = useFocusDisplayInfo();
  const windowFullscreen = useFocusModeSessionStore((state) => state.windowFullscreen);
  const fullscreenOverride = useFocusModeSessionStore((state) => state.fullscreenOverride);
  const viewportWidth = useSyncExternalStore(subscribeToViewportWidth, readViewportWidth);
  const interfaceFontSize = useClientSettings((settings) => settings.fontSizeInterface);
  const [rightPanelPlacement, setRightPanelPlacement] = useState<FocusRightPanelPlacement | null>(
    null,
  );

  const wanted = resolveFocusModeWanted({ preferences, windowFullscreen, fullscreenOverride });
  const arrangement = resolveFocusArrangement({
    preference: preferences.focusModeLayout,
    viewportWidth,
    isLaptopDisplay: displayInfo?.isLaptopDisplay === true,
  });
  const widthPercent =
    arrangement === "left-aligned"
      ? preferences.focusModeSingleGutterWidthPercent
      : preferences.focusModeWidthPercent;
  // The core is sized as though the sidebar were open, so toggling the sidebar never moves a gutter.
  const focusLayout = resolveFocusLayout({
    viewportWidth,
    widthPercent,
    arrangement,
    sidebarOpen: true,
    savedSidebarWidth: readSavedSidebarWidth(),
    minSidebarWidth: resolveThreadSidebarMinimumWidth(0, interfaceFontSize),
  });
  const active = wanted && focusLayout.active;
  const activeArrangement = active ? focusLayout.arrangement : null;
  const maximized = active && rightPanelPlacement?.maximized === true;
  const occupied = active && rightPanelPlacement?.occupied === true && !maximized;
  const layout = active ? focusLayout : fullWidthLayout(viewportWidth, 0, arrangement);
  const hasLeftGutter = active && layout.leftGutterWidth > 0;
  const coreLeft = active && !maximized ? layout.leftGutterWidth : 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the active arrangement before paint so menus and the command palette match the rendered gutters
  useLayoutEffect(() => {
    setActiveFocusArrangement(activeArrangement);
    return () => setActiveFocusArrangement(null);
  }, [activeArrangement]);

  useFocusGutterPopoutBridge({ active, arrangement: activeArrangement });

  // Toasts and input requests stay over the core column, even where the right panel spans the
  // right gutter, so they never jump as the panel opens or float over a pop-out.
  useMainWorkspaceInsets(
    "focus-mode",
    active && !maximized ? { left: layout.leftGutterWidth, right: layout.rightGutterWidth } : null,
  );

  const value: FocusModeLayoutContextValue = {
    isFocusModeActive: active,
    layout,
    coreLeft,
    rightPanelOccupied: occupied,
    rightPanelMaximized: maximized,
    setRightPanelPlacement,
  };

  const shellStyle: CSSProperties | undefined = active
    ? ({
        gridTemplateColumns: hasLeftGutter
          ? `${layout.leftGutterWidth}px ${layout.coreWidth}px ${layout.rightGutterWidth}px`
          : `${layout.coreWidth}px ${layout.rightGutterWidth}px`,
        "--jones-focus-core-left": `${coreLeft}px`,
        "--jones-focus-left-gutter-width": `${layout.leftGutterWidth}px`,
        "--jones-focus-core-width": `${layout.coreWidth}px`,
        "--jones-focus-right-gutter-width": `${layout.rightGutterWidth}px`,
        // The titlebar controls are fixed to the viewport, so they are moved onto the workspace's
        // edges. The right controls stay at the window edge when the panel occupies that gutter.
        "--workspace-controls-left": `calc(${coreLeft}px + env(safe-area-inset-left, 0px) + 0.75rem)`,
        ...(occupied || maximized
          ? {}
          : {
              "--workspace-controls-right": `calc(${layout.rightGutterWidth}px + env(safe-area-inset-right, 0px) + 0.75rem)`,
            }),
      } as CSSProperties)
    : undefined;
  const coreStyle: CSSProperties | undefined = active
    ? {
        gridColumn: hasLeftGutter
          ? maximized
            ? "1 / 4"
            : occupied
              ? "2 / 4"
              : "2 / 3"
          : maximized || occupied
            ? "1 / 3"
            : "1 / 2",
        gridRow: 1,
      }
    : undefined;

  return (
    <FocusModeLayoutContext value={value}>
      <div
        className={cn(
          active ? "grid h-dvh w-screen grid-rows-1 overflow-hidden bg-black" : "contents",
        )}
        data-focus-mode={active ? "active" : "off"}
        data-focus-arrangement={activeArrangement ?? "off"}
        data-focus-shell=""
        style={shellStyle}
      >
        {hasLeftGutter ? (
          <FocusGutter
            side="left"
            hidden={maximized}
            column="1 / 2"
            headerInsets={leftGutterHeaderInsets(windowFullscreen)}
          >
            <PopoutGutterSlot slot="left" />
          </FocusGutter>
        ) : null}
        <div
          className={active ? "min-h-0 min-w-0 overflow-hidden" : "contents"}
          data-focus-core=""
          data-focus-right-panel={occupied ? "gutter" : maximized ? "maximized" : "none"}
          style={coreStyle}
        >
          {children}
        </div>
        {active ? (
          <FocusGutter
            side="right"
            hidden={occupied || maximized}
            column={hasLeftGutter ? "3 / 4" : "2 / 3"}
          >
            <PopoutGutterSlot slot="right" />
          </FocusGutter>
        ) : null}
      </div>
    </FocusModeLayoutContext>
  );
}

/**
 * Where a pop-out header in the left gutter starts and ends. That gutter holds the window's top-left
 * corner, so its header clears the macOS traffic lights, or a native caption area on the left; the
 * native caption buttons on the right sit over the other gutter.
 */
function leftGutterHeaderInsets(windowFullscreen: boolean): CSSProperties {
  const macosTrafficLights = isElectron && isMacPlatform(navigator.platform) && !windowFullscreen;
  return {
    "--jones-popout-header-start": macosTrafficLights
      ? "var(--desktop-window-controls-inset, 90px)"
      : "calc(env(titlebar-area-x, 0px) + 0.75rem)",
    "--jones-popout-header-end": "0.75rem",
  } as CSSProperties;
}

/**
 * A hidden gutter renders none of its children. Hiding them with CSS would leave a pop-out's chat
 * mounted, still listening for window focus to mark its thread read while nobody can see it. A
 * pane in the gutter reaches the top of the window, like the chat beside it; only an empty gutter
 * keeps a strip to drag the window by.
 */
function FocusGutter({
  side,
  hidden,
  column,
  headerInsets,
  children,
}: {
  readonly side: "left" | "right";
  readonly hidden: boolean;
  readonly column: string;
  readonly headerInsets?: CSSProperties | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div
      // Above the sidebar (z-10), so a collapsing sidebar slides out from under the gutter.
      className="relative z-20 flex min-h-0 min-w-0 flex-col bg-black [-webkit-app-region:no-drag]"
      data-focus-gutter={side}
      hidden={hidden}
      style={{ gridColumn: column, gridRow: 1, ...headerInsets }}
    >
      {hidden ? null : children}
    </div>
  );
}
