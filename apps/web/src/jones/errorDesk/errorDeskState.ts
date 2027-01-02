import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import {
  createEnvironmentCommand,
  createEnvironmentQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ERROR_DESK_ROUTE,
  ErrorDeskFailure,
  type ErrorDeskIncident,
  type ErrorDeskRequest,
  ErrorDeskResponse,
} from "@t3tools/contracts/jones/errorDesk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const READ_TIMEOUT_MS = 15_000;
/** Starting a fixer checks accounts and fetches the base branch first. */
const START_TIMEOUT_MS = 90_000;
const LIST_LIMIT = 200;

const decodeResponse = Schema.decodeUnknownEffect(ErrorDeskResponse);
const decodeFailure = Schema.decodeUnknownOption(ErrorDeskFailure);

/** `outdated` is a server without this part of the Error Desk. */
export class ErrorDeskRequestError extends Schema.TaggedError<ErrorDeskRequestError>()(
  "ErrorDeskRequestError",
  {
    code: Schema.String,
    message: Schema.String,
    threadId: Schema.optionalKey(Schema.String),
    prUrl: Schema.optionalKey(Schema.String),
  },
) {}

const outdated = () =>
  new ErrorDeskRequestError({
    code: "outdated",
    message: "This computer runs an older version without this part of the Error Desk.",
  });

/** What the desk's answer means. A server without the route sends something that is not its JSON. */
export const readAnswer = Effect.fn("errorDesk.readAnswer")(function* (answer: {
  readonly status: number;
  readonly body: unknown;
}) {
  if (answer.status === 200)
    return yield* decodeResponse(answer.body).pipe(Effect.mapError(outdated));
  const failure = decodeFailure(answer.body);
  // A request this server does not know reads as unreadable to it.
  if (Option.isNone(failure) || failure.value.code === "invalid_request") return yield* outdated();
  return yield* new ErrorDeskRequestError(failure.value);
});

const post = Effect.fn("errorDesk.post")(function* (
  url: string,
  headers: { readonly authorization?: string; readonly dpop?: string },
  request: ErrorDeskRequest,
) {
  const http = yield* HttpClient.HttpClient;
  const response = yield* http.execute(
    HttpClientRequest.post(url).pipe(
      HttpClientRequest.setHeaders({ ...headers }),
      HttpClientRequest.bodyJsonUnsafe(request),
    ),
  );
  const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
  return { status: response.status, body };
});

const ask = Effect.fn("errorDesk.ask")(function* (request: ErrorDeskRequest) {
  let requestUrl = "";
  const answer = yield* executeConnectedEnvironmentHttpRequest({
    // The desk answers on its own route, so this group only supplies the signed base address.
    group: "settlementRestore",
    method: "POST",
    timeoutMs: request.action === "start" ? START_TIMEOUT_MS : READ_TIMEOUT_MS,
    url: (urls) => {
      requestUrl = urls
        .inspect()
        .replace("/api/jones/settlement-restores/inspect", ERROR_DESK_ROUTE);
      return requestUrl;
    },
    request: ({ headers }) => post(requestUrl, headers, request),
    isUnauthorizedResponse: ({ status }) => status === 401,
  });
  return yield* readAnswer(answer);
});

const list = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "error-desk:list",
  execute: (input: { readonly includeDismissed: boolean }) =>
    ask({ action: "list", includeDismissed: input.includeDismissed, limit: LIST_LIMIT }),
  staleTimeMs: 0,
});

type Change = Extract<ErrorDeskRequest, { readonly action: "start" | "dismiss" | "report" }>;

export const errorDesk = {
  list,
  show: createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
    label: "error-desk:show",
    execute: (input: { readonly incidentId: string }) =>
      ask({ action: "show", incidentId: input.incidentId }),
    staleTimeMs: 0,
  }),
  preview: createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
    label: "error-desk:preview",
    execute: (input: { readonly summary: string }) =>
      ask({ action: "preview-report", summary: input.summary }),
    idleTtlMs: 1_000,
  }),
  change: createEnvironmentCommand(connectionAtomRuntime, {
    label: "error-desk:change",
    execute: (input: Change) => ask(input),
    concurrency: {
      mode: "singleFlight",
      key: ({ environmentId, input }) =>
        JSON.stringify([
          environmentId,
          input.action,
          input.action === "report" ? input.requestId : input.incidentId,
        ]),
    },
  }),
};

export function refreshErrorDesk(environmentId: EnvironmentId) {
  for (const includeDismissed of [false, true])
    appAtomRegistry.refresh(list({ environmentId, input: { includeDismissed } }));
}

/** States in which a pull request or a merged fix already covers the error. */
const COVERED: ReadonlySet<string> = new Set([
  "pr_open",
  "merged_waiting_install",
  "installed_watching",
  "verified_installed",
]);

/** What the row's main button does. An incident without `fixer` comes from an older server. */
export function fixerAction(
  incident: ErrorDeskIncident,
): "start" | "finish" | "open" | "person" | "none" {
  if (incident.state === "dismissed" || incident.state === "regressed") return "none";
  if (incident.fixer?.state === "active") return "open";
  if (incident.fixer?.state === "starting") return "finish";
  if (incident.verdict === "needs_owner") return "person";
  return COVERED.has(incident.state) || incident.fixer === undefined ? "none" : "start";
}

export interface ErrorReportDraft {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly text: string;
}

export const errorReportDraftAtom = Atom.make<ErrorReportDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("error-desk:report-draft"),
);

export const openErrorReport = (draft: ErrorReportDraft | null) =>
  appAtomRegistry.set(errorReportDraftAtom, draft);
