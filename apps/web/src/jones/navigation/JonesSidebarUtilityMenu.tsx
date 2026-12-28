import { SidebarThreadUndoNotice } from "../../components/sidebar/SidebarThreadUndoNotice";
import {
  ArrowLeftIcon,
  ChartNoAxesColumnIcon,
  EllipsisIcon,
  GiftIcon,
  MicIcon,
  InboxIcon,
  SettingsIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { memo, type ReactNode } from "react";
import { usePullRequestsSupported } from "../../state/environments";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { useWrappedUnopened } from "../../state/wrappedNotice";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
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
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { isNavigationEntryShown, navigationEntryForPath } from "./navigationEntries";

import { RemoteAdmissionCount } from "../remoteAdmission/RemoteAdmissionAttention";
import { useAdmissionOverview } from "../remoteAdmission/useAdmission";
import { SidebarUiVariationsButton } from "../uiVariations/SidebarUiVariationsButton";
import { SidebarDatabaseLogWarning } from "../hostStatus/SidebarDatabaseLogWarning";
import { SidebarSlowRequestWarning } from "../hostStatus/SidebarSlowRequestWarning";

const primaryDestinations = [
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
] as const;

/** Rarely used destinations. They live behind the More button so the row fits a narrow sidebar. */
const moreDestinations = [
  {
    path: "/requests",
    label: "Requests",
    icon: InboxIcon,
    description: "Review incoming remote tasks",
  },
  {
    path: "/work-queue",
    label: "Prompts",
    icon: MicIcon,
    description: "Review pending, queued and sent prompts",
  },
  {
    path: "/wrapped",
    label: msg("Wrapped 2026"),
    icon: GiftIcon,
    description: msg("Your year in Jones Code."),
  },
] as const;

type MoreDestination = (typeof moreDestinations)[number];

function isDestinationActive(path: string, pathname: string): boolean {
  return (
    pathname === path ||
    (path === "/work-queue" && pathname === "/voice-review") ||
    (path === "/settings" &&
      (pathname.startsWith("/settings/") || pathname.startsWith("/projects/")))
  );
}

function SidebarMoreMenu({
  destinations,
}: {
  readonly destinations: ReadonlyArray<MoreDestination>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const { held } = useAdmissionOverview();
  const isWrappedUnopened = useWrappedUnopened();
  const requestsNeedReview =
    held > 0 && destinations.some((destination) => destination.path === "/requests");
  const label = requestsNeedReview ? gt`More, requests need review` : gt`More`;

  return (
    <SidebarMenuItem className="shrink-0">
      <Menu>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <SidebarMenuButton aria-label={label} size="icon">
                    <EllipsisIcon />
                    {requestsNeedReview ? (
                      <span
                        aria-hidden
                        className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
                      />
                    ) : null}
                  </SidebarMenuButton>
                }
              />
            }
          />
          <TooltipPopup side="top">{label}</TooltipPopup>
        </Tooltip>
        <MenuPopup side="top" align="start">
          {destinations.map(({ path, label: rawLabel, icon: Icon }) => (
            <MenuItem
              key={path}
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                void navigate({ to: path });
              }}
            >
              <Icon aria-hidden />
              {m(rawLabel)}
              {path === "/requests" ? (
                <span className="ms-auto empty:hidden">
                  <RemoteAdmissionCount />
                </span>
              ) : null}
              {path === "/wrapped" && isWrappedUnopened ? (
                <span aria-hidden className="ms-auto size-2 rounded-full bg-primary" />
              ) : null}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </SidebarMenuItem>
  );
}

export const JonesSidebarUtilityMenu = memo(function JonesSidebarUtilityMenu({
  account,
}: {
  readonly account?: ReactNode;
}) {
  const navigate = useNavigate();
  const m = useMessages();
  const returnToConversation = useNavigateToMainApp();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const pullRequestsSupported = usePullRequestsSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const isShown = (path: string) =>
    isNavigationEntryShown(navigationEntryForPath(path), hiddenEntries, false);
  // The open page keeps its own button so "Back to conversation" stays one click away.
  const rowDestinations = [
    ...primaryDestinations,
    ...moreDestinations.filter(({ path }) => isDestinationActive(path, pathname)),
  ];
  const menuDestinations = moreDestinations.filter(
    ({ path }) => !isDestinationActive(path, pathname) && isShown(path),
  );

  return (
    // Wrap status and account actions together before they crowd the navigation icons.
    <div className="@container/utility">
      <div className="flex flex-wrap items-center gap-1">
        <SidebarMenu className="w-auto max-w-full flex-row flex-wrap items-center @max-[15rem]/utility:[&_[data-size=icon]]:w-7">
          {rowDestinations.map(
            ({ path, label: rawLabel, icon: Icon, description: rawDescription }) => {
              if (path === "/pull-requests" && !pullRequestsSupported) return null;
              const label = typeof rawLabel === "string" ? rawLabel : m(rawLabel);
              const description =
                typeof rawDescription === "string" ? rawDescription : m(rawDescription);
              const active = isDestinationActive(path, pathname);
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
            },
          )}
          <SidebarUiVariationsButton />
          {menuDestinations.length > 0 ? <SidebarMoreMenu destinations={menuDestinations} /> : null}
        </SidebarMenu>
        <SidebarMenu className="w-auto max-w-full flex-auto flex-row flex-wrap items-center justify-end empty:hidden [&>li]:min-w-8">
          <SidebarThreadUndoNotice />
          <SidebarUpdatePill />
          <SidebarDatabaseLogWarning />
          <SidebarSlowRequestWarning />
          {account ? (
            <SidebarMenuItem className="shrink-0 empty:hidden">{account}</SidebarMenuItem>
          ) : null}
        </SidebarMenu>
      </div>
    </div>
  );
});
