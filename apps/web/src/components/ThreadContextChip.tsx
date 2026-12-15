import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isDelegatedAppThread,
  type OrchestrationV2ThreadLinkMetadata,
  type ThreadContextRecord,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";
import { useGT } from "gt-react";

import { SubagentTag } from "~/jones/remoteAgentLineage/SubagentTag";
import { useLinkedThreadWorkstreamMenu } from "~/jones/workstreams/useLinkedThreadWorkstreamMenu";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { resolveThreadOpenRoute } from "~/lib/sideChatPane";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useProject, useQuietThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { ProjectFavicon } from "./ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title" | "excerpt">;
  metadata?: OrchestrationV2ThreadLinkMetadata | null;
  copyMarkdown?: string;
  unreadable?: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId } = props.record;
  const shell = useQuietThreadShell({ environmentId, threadId });
  const lookup = useEnvironmentQuery(
    shell === null && props.metadata === undefined
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  const metadata = props.metadata === undefined ? lookup.data?.[threadId] : props.metadata;
  const projectId = shell?.projectId ?? metadata?.projectId;
  const project = useProject(projectId ? scopeProjectRef(environmentId, projectId) : null);
  const title = shell?.title?.trim() || metadata?.title.trim() || props.record.title;
  const navigate = useNavigate();
  const resolved = shell !== null || metadata != null;
  const isSubagent = shell ? isDelegatedAppThread(shell) : metadata?.isSubagent === true;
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
                  if (shell?.lineage.sideChat !== true || event.button !== 0) return;
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  // A side chat opens as a tab beside its parent, not as its own page.
                  event.preventDefault();
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      resolveThreadOpenRoute({ environmentId, threadId }, shell, view !== window),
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
              <ProjectFavicon project={project} className="size-[1em] self-center" />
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
