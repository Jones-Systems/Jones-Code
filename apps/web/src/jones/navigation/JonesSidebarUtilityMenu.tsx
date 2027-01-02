import { SidebarThreadUndoNotice } from "../../components/sidebar/SidebarThreadUndoNotice";
import { ArrowLeftIcon, EllipsisIcon, SettingsIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import type { SidebarButtonId } from "@t3tools/contracts/jones/sidebarButtons";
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
import { readPullRequestListPreferences } from "../../components/pullRequest/pullRequestListPreferences";
import { useNavigateToMainApp } from "../../components/sidebar/mainAppLocation";
import { SidebarUpdatePill } from "../../components/sidebar/SidebarUpdatePill";
import { SIDEBAR_BUTTONS } from "./navigationEntries";
import { useSidebarButtonLayout } from "./useSidebarButtons";

import { RemoteAdmissionCount } from "../remoteAdmission/RemoteAdmissionAttention";
import { useAdmissionOverview } from "../remoteAdmission/useAdmission";
import { SidebarUiVariationsButton } from "../uiVariations/SidebarUiVariationsButton";
import { SidebarDatabaseLogWarning } from "../hostStatus/SidebarDatabaseLogWarning";
import { SidebarSlowRequestWarning } from "../hostStatus/SidebarSlowRequestWarning";
import { SidebarPullRequestWatchWarning } from "../settings/SettingsFileHealthNotice";

const SETTINGS_BUTTON = {
  path: "/settings",
  label: msg("Settings"),
  icon: SettingsIcon,
  description: msg("App and environment settings"),
} as const;

function isDestinationActive(path: string, pathname: string): boolean {
  return (
    pathname === path ||
    (path === "/work-queue" && pathname === "/voice-review") ||
    (path === "/settings" &&
      (pathname.startsWith("/settings/") || pathname.startsWith("/projects/")))
  );
}

function SidebarMoreMenu({ buttons }: { readonly buttons: ReadonlyArray<SidebarButtonId> }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const { held } = useAdmissionOverview();
  const isWrappedUnopened = useWrappedUnopened();
  const requestsNeedReview = held > 0 && buttons.includes("requests");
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
          {buttons.map((id) => {
            const { path, label: rawLabel, icon: Icon } = SIDEBAR_BUTTONS[id];
            return (
              <MenuItem
                key={id}
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  if (id === "uiVariations") void navigate({ to: path, hash: "ui-variations" });
                  else if (id === "pullRequests")
                    void navigate({ to: path, search: readPullRequestListPreferences() });
                  else void navigate({ to: path });
                }}
              >
                <Icon aria-hidden />
                {m(rawLabel)}
                {id === "requests" ? (
                  <span className="ms-auto empty:hidden">
                    <RemoteAdmissionCount />
                  </span>
                ) : null}
                {id === "wrapped" && isWrappedUnopened ? (
                  <span aria-hidden className="ms-auto size-2 rounded-full bg-primary" />
                ) : null}
              </MenuItem>
            );
          })}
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
  const layout = useSidebarButtonLayout();
  const isWrappedUnopened = useWrappedUnopened();
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  // UI Variations opens in place, so it never counts as the open page.
  const isOpenPage = (id: SidebarButtonId) =>
    id !== "uiVariations" && isDestinationActive(SIDEBAR_BUTTONS[id].path, pathname);
  const isSupported = (id: SidebarButtonId) => id !== "pullRequests" || pullRequestsSupported;
  // The open page keeps its own button so "Back to conversation" stays one click away.
  const rowButtons = [
    ...layout.bar,
    ...[...layout.more, ...layout.hidden].filter((id) => isOpenPage(id)),
  ].filter(isSupported);
  const menuButtons = layout.more.filter((id) => !isOpenPage(id) && isSupported(id));

  return (
    // Wrap status and account actions together before they crowd the navigation icons.
    <div className="@container/utility">
      <div className="flex flex-wrap items-center gap-1">
        <SidebarMenu className="w-auto max-w-full flex-row flex-wrap items-center @max-[15rem]/utility:[&_[data-size=icon]]:w-7">
          {(["settings", ...rowButtons] as const).map((id) => {
            if (id === "uiVariations") return <SidebarUiVariationsButton key={id} />;
            const {
              path,
              label: rawLabel,
              icon: Icon,
              description,
            } = id === "settings" ? SETTINGS_BUTTON : SIDEBAR_BUTTONS[id];
            const label = m(rawLabel);
            const active = isDestinationActive(path, pathname);
            return (
              <SidebarMenuItem key={id} className="shrink-0">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <SidebarMenuButton
                        aria-label={active ? `Back to conversation from ${label}` : label}
                        isActive={active}
                        size="icon"
                        className={id === "requests" ? "has-[span]:min-w-max" : undefined}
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
                        {id === "requests" ? <RemoteAdmissionCount /> : null}
                        {id === "settings" && !active && hasMcpFailures ? (
                          <span
                            aria-hidden
                            className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                          />
                        ) : null}
                        {id === "wrapped" && !active && isWrappedUnopened ? (
                          <span
                            aria-hidden
                            className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
                          />
                        ) : null}
                      </SidebarMenuButton>
                    }
                  />
                  <TooltipPopup side="top">
                    {active ? `${label} · Back to conversation` : `${label} · ${m(description)}`}
                  </TooltipPopup>
                </Tooltip>
              </SidebarMenuItem>
            );
          })}
          {menuButtons.length > 0 ? <SidebarMoreMenu buttons={menuButtons} /> : null}
        </SidebarMenu>
        <SidebarMenu className="w-auto max-w-full flex-auto flex-row flex-wrap items-center justify-end empty:hidden [&>li]:min-w-8">
          <SidebarThreadUndoNotice />
          <SidebarUpdatePill />
          <SidebarDatabaseLogWarning />
          <SidebarPullRequestWatchWarning />
          <SidebarSlowRequestWarning />
          {account ? (
            <SidebarMenuItem className="shrink-0 empty:hidden">{account}</SidebarMenuItem>
          ) : null}
        </SidebarMenu>
      </div>
    </div>
  );
});
