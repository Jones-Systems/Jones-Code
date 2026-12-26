import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Globe2Icon, LockIcon } from "lucide-react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { usePreviewSession } from "../../components/preview/usePreviewSession";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../../previewMiniPlayerStore";
import { useThreadPreviewState } from "../../previewStateStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentSupportsServerBrowser } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useMachineLocation } from "../remoteAgentLineage/useMachineLocation";
import { latestAgentTab } from "./agentTabs";

export interface ChildAgent {
  readonly ref: ScopedThreadRef;
  readonly title: string | null;
}

/** Each child costs one small list request, so only the latest ones are asked. */
const CHILD_LIMIT = 20;

/**
 * One row for each delegated child that has a browser tab. It stays in view while the Linked
 * section is collapsed, so a page that waits for a person can be found from the parent thread.
 */
export function ChildBrowsers(props: {
  readonly parentRef: ScopedThreadRef;
  /** Latest first. */
  readonly agents: ReadonlyArray<ChildAgent>;
}) {
  const gt = useGT();
  const agents = new Map(props.agents.map((agent) => [scopedThreadKey(agent.ref), agent]));
  return (
    <div role="group" aria-label={gt`Agent browsers`} className="pb-1 empty:hidden">
      {[...agents].slice(0, CHILD_LIMIT).map(([key, agent]) => (
        <ChildBrowser key={key} parentRef={props.parentRef} agent={agent} />
      ))}
    </div>
  );
}

function ChildBrowser(props: { readonly parentRef: ScopedThreadRef; readonly agent: ChildAgent }) {
  const { environmentId } = props.agent.ref;
  const connected = useEnvironment(environmentId)?.connection.phase === "connected";
  const supported = useEnvironmentSupportsServerBrowser(environmentId);
  return connected && supported ? <ChildBrowserRow {...props} /> : null;
}

function ChildBrowserRow({
  parentRef,
  agent,
}: {
  readonly parentRef: ScopedThreadRef;
  readonly agent: ChildAgent;
}) {
  const gt = useGT();
  usePreviewSession(agent.ref);
  const tab = latestAgentTab(useThreadPreviewState(agent.ref));
  const navigate = useNavigate();
  const machine = useMachineLocation(agent.ref.environmentId);
  if (!tab) return null;
  const open = () => {
    if (agent.ref.environmentId === parentRef.environmentId) {
      usePreviewMiniPlayerStore
        .getState()
        .open(parentRef, browserMiniPlayerSource(tab.tabId, agent.ref.threadId));
      return;
    }
    // A floating browser streams from its chat's own machine, so go to the child's thread instead.
    useRightPanelStore.getState().openBrowser(agent.ref, tab.tabId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(agent.ref),
    });
  };
  const title = agent.title ?? gt`Subagent`;
  const Icon = tab.privateSignIn ? LockIcon : Globe2Icon;
  const elsewhere =
    agent.ref.environmentId !== parentRef.environmentId && machine !== null ? machine : null;
  return (
    <ThreadDetailsControl
      size="sm"
      variant="ghost"
      part="row"
      aria-label={
        elsewhere
          ? gt`Open the browser of ${{ title }} on ${{ machine: elsewhere.label }}`
          : gt`Open the browser of ${{ title }}`
      }
      onClick={open}
    >
      <Icon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className={THREAD_DETAILS_PANEL_LABEL_CLASS}>{title}</span>
      <span aria-hidden className="min-w-2 flex-1" />
      <span className="shrink-0 text-2xs text-muted-foreground">
        {tab.privateSignIn
          ? gt`Private sign-in`
          : elsewhere
            ? gt`Browser on ${{ machine: elsewhere.shortLabel }}`
            : gt`Browser`}
      </span>
    </ThreadDetailsControl>
  );
}
