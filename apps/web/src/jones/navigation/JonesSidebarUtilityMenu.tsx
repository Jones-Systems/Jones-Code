import { SidebarThreadUndoNotice } from "../../components/sidebar/SidebarThreadUndoNotice";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  ChartNoAxesColumnIcon,
  MicIcon,
  InboxIcon,
  SettingsIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { memo } from "react";
import { usePullRequestsSupported } from "../../state/environments";
import { hasMcpFailuresAtom } from "../../state/presentation";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../../components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../../components/pullRequest/pullRequestListPreferences";
import { useNavigateToMainApp } from "../../components/sidebar/mainAppLocation";
import { SidebarUpdatePill } from "../../components/sidebar/SidebarUpdatePill";
import { SidebarHostPressureWarning } from "../../components/sidebar/SidebarHostPressureWarning";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { isNavigationEntryShown, navigationEntryForPath } from "./navigationEntries";

import { RemoteAdmissionCount } from "../remoteAdmission/RemoteAdmissionAttention";
import { SidebarUiVariationsButton } from "../uiVariations/SidebarUiVariationsButton";
import { SidebarSlowRequestWarning } from "../hostStatus/SidebarSlowRequestWarning";

const destinations = [
  {
    path: "/settings",
    label: "Settings",
    icon: SettingsIcon,
    description: "App and environment settings",
  },
  {
    path: "/pull-requests",
    label: "Pull Requests",
    icon: PullRequestGlyph.pullRequest,
    description: "Browse and manage pull requests",
  },
  {
    path: "/usage",
    label: "Usage",
    icon: ChartNoAxesColumnIcon,
    description: "Provider usage and token accounting",
  },
  {
    path: "/work-queue",
    label: "Prompts",
    icon: MicIcon,
    description: "Review pending, queued and sent prompts",
  },
  {
    path: "/requests",
    label: "Requests",
    icon: InboxIcon,
    description: "Review incoming remote tasks",
  },
  {
    path: "/conversations",
    label: "Conversation Library",
    icon: BookOpenIcon,
    description: "Browse imported ChatGPT conversations",
  },
] as const;

export const JonesSidebarUtilityMenu = memo(function JonesSidebarUtilityMenu() {
  const navigate = useNavigate();
  const returnToConversation = useNavigateToMainApp();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const pullRequestsSupported = usePullRequestsSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);

  return (
    // Keep room for undo and updates at the minimum sidebar width.
    <SidebarMenu className="flex-row items-center @max-[14.5rem]:has-[[data-host-pressure],[data-slow-requests]]:[&_[data-size=icon]]:max-w-6">
      {destinations.map(({ path, label, icon: Icon, description }) => {
        if (path === "/pull-requests" && !pullRequestsSupported) return null;
        const active =
          pathname === path ||
          (path === "/work-queue" && pathname === "/voice-review") ||
          (path === "/settings" &&
            (pathname.startsWith("/settings/") || pathname.startsWith("/projects/")));
        // A hidden destination stays visible while open so "Back to conversation" remains.
        if (!isNavigationEntryShown(navigationEntryForPath(path), hiddenEntries, active)) {
          return null;
        }
        return (
          <SidebarMenuItem key={path} className="shrink-0">
            <Tooltip>
              <TooltipTrigger
                render={
                  <SidebarMenuButton
                    aria-label={active ? `Back to conversation from ${label}` : label}
                    isActive={active}
                    size="icon"
                    onClick={() => {
                      if (isMobile) setOpenMobile(false);
                      if (active) {
                        void returnToConversation();
                        return;
                      }
                      if (path === "/pull-requests") {
                        void navigate({ to: path, search: readPullRequestListPreferences() });
                      } else {
                        void navigate({ to: path });
                      }
                    }}
                  >
                    {active ? <ArrowLeftIcon /> : <Icon />}
                    {path === "/requests" ? <RemoteAdmissionCount /> : null}
                    {path === "/settings" && !active && hasMcpFailures ? (
                      <span
                        aria-hidden
                        className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                      />
                    ) : null}
                  </SidebarMenuButton>
                }
              />
              <TooltipPopup side="top">
                {active ? `${label} · Back to conversation` : `${label} · ${description}`}
              </TooltipPopup>
            </Tooltip>
          </SidebarMenuItem>
        );
      })}
      <SidebarUiVariationsButton />
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
      <SidebarHostPressureWarning />
      <SidebarSlowRequestWarning />
    </SidebarMenu>
  );
});
