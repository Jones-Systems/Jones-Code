import { useAtomValue } from "@effect/atom-react";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import {
  isDelegatedAppThread,
  type OrchestrationV2ThreadLinkMetadata,
} from "@t3tools/contracts/orchestrationV2";
import { Link, useNavigate } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";

import { useClientSettings } from "~/hooks/useSettings";
import { SubagentTag } from "~/jones/remoteAgentLineage/SubagentTag";
import { useLinkedThreadWorkstreamMenu } from "~/jones/workstreams/useLinkedThreadWorkstreamMenu";
import { useProjectIconFallbacks } from "~/state/projects";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { readThreadShell, useProject } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const selectShellTitle = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.title.trim();
const selectShellProjectId = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.projectId;
const selectShellIsSubagent = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : isDelegatedAppThread(shell);

export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title" | "excerpt">;
  metadata?: OrchestrationV2ThreadLinkMetadata | null;
  copyMarkdown?: string;
  unreadable?: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.record;
  const threadRef = { environmentId, threadId };
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const shellTitle = useAtomValue(shellAtom, selectShellTitle);
  const shellProjectId = useAtomValue(shellAtom, selectShellProjectId);
  const shellIsSubagent = useAtomValue(shellAtom, selectShellIsSubagent);
  const lookup = useEnvironmentQuery(
    shellTitle === null && props.metadata === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = props.metadata === undefined ? lookup.data?.[threadId] : props.metadata;
  const projectId = shellProjectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  const title = shellTitle || metadata?.title.trim() || props.record.title;
  const navigate = useNavigate();
  const resolved = shellTitle !== null || metadata != null;
  const isSubagent = shellIsSubagent ?? metadata?.isSubagent === true;
  const workstream = useLinkedThreadWorkstreamMenu(
    resolved && !props.unreadable ? { environmentId, id: threadId } : null,
  );
  const view = useOwnerWindow();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="thread"
            {...(props.unreadable ? { state: "invalid" as const } : {})}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
                onClick={(event) => {
                  const shell = readThreadShell(threadRef);
                  if (shell?.lineage.sideChat !== true || event.button !== 0) return;
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  // A side chat opens as a tab beside its parent, not as its own page.
                  event.preventDefault();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      resolveThreadOpenRoute(threadRef, shell, view !== window),
                    ),
                  });
                }}
                draggable={false}
                onContextMenu={workstream.onContextMenu}
              />
            }
            aria-label={isSubagent ? gt`Subagent, ${{ title }}` : gt`Thread, ${{ title }}`}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            {project ? (
              <ProjectFavicon
                project={project}
                fallbackProjects={iconFallbacks}
                className="size-[1em] self-center"
              />
            ) : (
              <MessagesSquareIcon />
            )}
            <ContextChipLabel dir={textDirection(title)}>{title}</ContextChipLabel>
            {isSubagent && <SubagentTag />}
          </ContextChip>
        }
      />
      <TooltipPopup side="top">
        {resolved ? gt`Open thread` : gt`Thread no longer available`}
        {props.record.excerpt?.status === "captured"
          ? ". bounded point-in-time context attached"
          : props.record.excerpt?.status === "unavailable"
            ? `. context unavailable: ${props.record.excerpt.reason.replaceAll("_", " ")}; thread identity retained`
            : ""}
      </TooltipPopup>
      {workstream.picker}
    </Tooltip>
  );
}
