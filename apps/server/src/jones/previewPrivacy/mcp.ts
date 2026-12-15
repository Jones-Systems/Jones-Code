import {
  OrchestratorMcpFailure,
  PreviewAutomationError,
  PreviewAutomationStatus,
  PreviewPrivateSignInInput,
  PreviewSaveDownloadInput,
  PreviewSavedDownload,
  type PreviewListResult,
  type PreviewTabId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  PreviewAutomationBroker.PreviewAutomationBroker,
];
const failure = Schema.Union([PreviewAutomationError, OrchestratorMcpFailure]);

const browserTool = <T extends Tool.Any>(tool: T): T =>
  tool
    .annotate(Tool.OpenWorld, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients) as T;

export const PreviewPrivateSignInTool = browserTool(
  Tool.make("preview_private_sign_in", {
    description:
      "Hand the chosen tab to the user to sign in privately; use it instead of typing a password. Agents then cannot see or use the tab until the user releases control in the browser panel, which only the user can do. Ask the user to sign in, then check `preview_status` until it no longer reports `privacyMode`.",
    parameters: PreviewPrivateSignInInput,
    success: PreviewAutomationStatus,
    failure,
    dependencies,
  })
    .annotate(Tool.Title, "Hand tab to user for private sign-in")
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

export const PreviewSaveDownloadTool = browserTool(
  Tool.make("preview_save_download", {
    description:
      "Copy a completed `preview_status` download into this thread's attachments, where it outlives the tab and server restarts. Returns its `path`.",
    parameters: PreviewSaveDownloadInput,
    success: PreviewSavedDownload,
    failure,
    dependencies: [...dependencies, ServerConfig.ServerConfig],
  })
    .annotate(Tool.Title, "Save browser download")
    .annotate(Tool.Destructive, false),
);

const invoke = Effect.fn("PreviewPrivacy.invoke")(function* <A>(
  operation: "privateSignIn" | "saveDownload",
  input: { readonly tabId?: PreviewTabId | undefined; readonly [key: string]: unknown },
) {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const { tabId, ...operationInput } = input;
  const result = yield* broker.invoke<A>({
    scope,
    operation,
    input: operationInput,
    ...(tabId === undefined ? {} : { tabId }),
  });
  return { scope, result };
});

const decodeSavedDownload = Schema.decodeUnknownEffect(PreviewSavedDownload);
const unsaved = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "The browser did not return a saved attachment of this thread.",
  });

export const handlers = {
  preview_private_sign_in: McpToolAccess.actsAsCaller((input: PreviewPrivateSignInInput) =>
    invoke<PreviewAutomationStatus>("privateSignIn", input).pipe(
      Effect.map(({ result }) => result),
    ),
  ),
  // The browser writes the file; this accepts only an attachment of the calling thread.
  preview_save_download: McpToolAccess.actsAsCaller((input: PreviewSaveDownloadInput) =>
    Effect.gen(function* () {
      const { scope, result } = yield* invoke<unknown>("saveDownload", input);
      const saved = yield* decodeSavedDownload(result).pipe(Effect.mapError(unsaved));
      const config = yield* ServerConfig.ServerConfig;
      const segment = toSafeThreadAttachmentSegment(scope.thread.threadId);
      if (
        segment === null ||
        parseThreadSegmentFromAttachmentId(saved.id) !== segment ||
        resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: saved.id,
        }) !== saved.path
      )
        return yield* unsaved();
      return saved;
    }),
  ),
} satisfies McpToolAccess.Handlers<{
  preview_private_sign_in: typeof PreviewPrivateSignInTool;
  preview_save_download: typeof PreviewSaveDownloadTool;
}>;

/**
 * `t3_preview_list` reports each tab's address and title. Server browser tabs keep them only
 * when the server browser reports the tab in ordinary use; a private tab, one it does not
 * report, or an unreadable status leaves them out.
 */
export const withoutPrivateAddresses = Effect.fn("PreviewPrivacy.withoutPrivateAddresses")(
  function* (scope: McpInvocationContext.McpThreadInvocationScope, result: PreviewListResult) {
    if (!result.sessions.some((session) => session.runtime === "server")) return result;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const status = yield* broker
      .invoke<PreviewAutomationStatus>({
        scope,
        operation: "status",
        input: {},
        timeoutMs: 1_000,
        updateCurrentTab: false,
        failurePolicy: "request_only",
      })
      .pipe(Effect.option);
    const ordinary = new Set(
      Option.match(status, {
        onNone: () => [],
        onSome: ({ tabs }) =>
          (tabs ?? []).flatMap((tab) => (tab.privacyMode === "private" ? [] : [tab.tabId])),
      }),
    );
    return {
      ...result,
      sessions: result.sessions.map((session) =>
        session.runtime !== "server" || ordinary.has(session.tabId)
          ? session
          : { ...session, navStatus: { _tag: "Idle" as const } },
      ),
    };
  },
);
