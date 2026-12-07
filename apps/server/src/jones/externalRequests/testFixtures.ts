// @effect-diagnostics-next-line nodeBuiltinImport:off -- an independent signer for the raw webhook bytes under test.
import * as NodeCrypto from "node:crypto";
import * as EffectNodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  ThreadId,
  type DispatcherSlotState,
  type ExternalRequestLinkCreated,
  type JonesFeedbackPayloadV1,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { DispatcherSlotService } from "../dispatcher/DispatcherSlotService.ts";
import { classifyIngressSession } from "../ingressProvenance/principal.ts";
import migration from "../persistence/Migrations/190_JonesExternalRequests.ts";
import { ExternalRequestDelivery } from "./ExternalRequestDelivery.ts";
import { make, type ExternalRequestService } from "./ExternalRequestService.ts";

export const start = "2026-12-07T12:00:00.000Z";
export const threadId = ThreadId.make("dispatcher-thread");
export const projectId = ProjectId.make("test-project");
export const actor = (subject = "desktop-bootstrap", sessionId = "owner") => ({
  sessionId,
  principal: classifyIngressSession({
    subject,
    method: "bootstrap",
    scopes: [AuthOrchestrationOperateScope, AuthOrchestrationReadScope],
  }),
});
export const owner = actor();
export const testSlot: DispatcherSlotState = {
  slot: "primary",
  revision: 1,
  binding: { threadId, threadCreatedAt: start, projectId, updatedAt: start },
  previousThreadId: null,
  status: "ready",
  modelSummary: null,
};
export const payload = (patch: Partial<JonesFeedbackPayloadV1> = {}): JonesFeedbackPayloadV1 => ({
  schema: "jones-feedback/1",
  submissionId: "submission-1",
  receivedAt: start,
  linkLabel: "Visitor-supplied label",
  origin: "https://feedback.example.test",
  category: "bug",
  note: "The page is blank.",
  reporterName: "Fixture",
  pagePath: "/home",
  pageTitle: "Home",
  target: null,
  context: { viewport: 600 },
  client: { version: "1" },
  ...patch,
});
export const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const signBody = (signingSecret: string, body: Uint8Array) =>
  "sha256=" + NodeCrypto.createHmac("sha256", signingSecret).update(body).digest("hex");

export const deliveryInput = (
  link: ExternalRequestLinkCreated,
  body = encoded(payload()),
  patch: Partial<Parameters<ExternalRequestService["Service"]["receive"]>[0]> = {},
) => ({
  hookId: link.linkId,
  token: link.webhookUrl.split("/").at(-1)!,
  headers: { "x-feedback-signature": signBody(link.signingSecret, body) },
  readBody: Effect.succeed(body),
  relayDeliveryId: Effect.succeedNone,
  ...patch,
});

export const memory = NodeSqliteClient.layer({ filename: ":memory:" });
export const fixture = Effect.fn("ExternalRequestTest.fixture")(function* (
  delivery: Partial<ExternalRequestDelivery["Service"]> = {},
) {
  yield* TestClock.setTime(Date.parse(start));
  yield* migration;
  const slot = yield* Ref.make(testSlot);
  const archived = yield* Ref.make(false);
  const dependencies = Layer.mergeAll(
    EffectNodeCrypto.layer,
    Layer.mock(ExternalRequestDelivery)({
      deliver: () => Effect.die("No dispatch expected during intake"),
      ...delivery,
    }),
    Layer.mock(DispatcherSlotService)({ get: Ref.get(slot) }),
    Layer.mock(ProjectionStoreV2)({
      getThreadShell: (id) =>
        Ref.get(archived).pipe(
          Effect.map((value) =>
            id === threadId
              ? ({
                  id,
                  createdAt: DateTime.makeUnsafe(start),
                  archivedAt: value ? DateTime.makeUnsafe(start) : null,
                  deletedAt: null,
                } as never)
              : null,
          ),
        ),
    }),
  );
  const service = yield* make({ worker: false }).pipe(Effect.provide(dependencies));
  const link = yield* service.createLink(owner, {
    label: "Feedback",
    route: { kind: "dispatcher" },
    allowedOrigins: ["https://feedback.example.test"],
  });
  const reload = make({ worker: false }).pipe(Effect.provide(dependencies));
  return { service, reload, link, slot, archived };
});
