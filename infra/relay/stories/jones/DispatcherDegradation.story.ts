import { describe, expect, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DISPATCHER_AWARENESS_THREAD_KEY,
  type DispatcherDegradation,
} from "@t3tools/contracts/jones/dispatcher";
import { RELAY_ACTIVITY_PUBLISH_TYP } from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as RelaySchema from "../../src/persistence/schema.ts";
import * as Crypto from "../../testkit/story/Crypto.ts";
import * as Story from "../../testkit/story/Story.ts";

const decodeJson = (text: string) => JSON.parse(text) as Record<string, unknown>;
const encodeJson = (value: unknown) => JSON.stringify(value);

const fcmMessages = (requests: ReadonlyArray<{ readonly bodyText: string }>) =>
  requests.map(
    (request) =>
      (
        decodeJson(request.bodyText) as {
          readonly message: { readonly token: string; readonly data: Record<string, string> };
        }
      ).message,
  );

const queuedJobIds = (batch: ReadonlyArray<unknown>) =>
  batch.map((body) => (body as { readonly payload: { readonly jobId: string } }).payload.jobId);

const dispatcherThreadId = ThreadId.make("dispatcher:fixture");
const failedRunId = RunId.make("run:fixture");

/**
 * Publishes a signed Dispatcher slot event on the reserved awareness thread. `bodyRevision`
 * sends a different slot revision than the one the host signed.
 */
const publishDegradation = (
  host: Story.HostRef,
  issue: DispatcherDegradation["issue"],
  slotRevision: number,
  bodyRevision = slotRevision,
  failedRun?: DispatcherDegradation["failedRun"],
): Story.StoryStep =>
  Story.do(`${host.id} publishes Dispatcher ${issue.status} revision ${slotRevision}`, (state) =>
    Effect.gen(function* () {
      const identity = state.ensureHost(host);
      const linked = state.getLinkedHost(host);
      const nowMs = yield* Clock.currentTimeMillis;
      const nowSeconds = Math.floor(nowMs / 1_000);
      const degradation: DispatcherDegradation = {
        slot: "primary",
        slotRevision,
        threadId: dispatcherThreadId,
        observedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        issue,
        ...(failedRun && { failedRun }),
      };
      const proof = yield* identity.signJwt(
        {
          iss: `t3-env:${identity.environmentId}`,
          sub: identity.environmentId,
          aud: Crypto.TEST_RELAY_ISSUER,
          jti: Crypto.randomJti(),
          iat: nowSeconds,
          exp: nowSeconds + 120,
          environmentId: identity.environmentId,
          threadId: DISPATCHER_AWARENESS_THREAD_KEY,
          state: null,
          dispatcherDegradation: degradation,
        },
        { typ: RELAY_ACTIVITY_PUBLISH_TYP },
      );
      yield* state.http(
        "POST",
        `/v1/environments/${host.id}/threads/${encodeURIComponent(DISPATCHER_AWARENESS_THREAD_KEY)}/agent-activity`,
        {
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeJson({
            state: null,
            proof,
            dispatcherDegradation: { ...degradation, slotRevision: bodyRevision },
          }),
        },
      );
    }),
  );

describe("Jones: Dispatcher degradation alerts", () => {
  const story = Story.make({ name: "jones-dispatcher-degradation" });

  it.effect(
    "routes a signed slot event to iOS and Android as stable standalone alerts and stops after unlink",
    () => {
      const alice = Story.User.ref("user_dispatcher");
      const box = Story.Host.ref("env-dispatcher-1");
      const iphone = Story.Device.ios("ios-dispatcher", { pushToken: "apns-dispatcher-1" });
      const pixel = Story.Device.android("android-dispatcher", { pushToken: "fcm-dispatcher-1" });
      const needsReset = { status: "needs_reset", reason: "thread_unavailable" } as const;
      const needsCheckout = { status: "needs_checkout", reason: "checkout_unavailable" } as const;

      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        Story.User.registerDevice(alice, iphone),
        Story.ok(),
        Story.User.registerDevice(alice, pixel),
        Story.ok(),
        // The slot alert is a standalone push even while a Live Activity is registered.
        Story.User.registerLiveActivity(alice, iphone, "la-dispatcher-1"),
        Story.ok(),
        Story.drainApns(),
        Story.drainFcm(),
        Story.External.clearRecorded("apns"),
        Story.External.clearRecorded("fcm"),

        // A body that differs from the signed slot event is rejected.
        publishDegradation(box, needsReset, 2, 3),
        Story.status(401),

        publishDegradation(box, needsCheckout, 2),
        Story.ok({ dispatcherDegradationAccepted: true }),
        Story.drainFcm(),
        publishDegradation(box, needsCheckout, 2),
        Story.ok({ dispatcherDegradationAccepted: true }),
        Story.drainFcm(),
        Story.advance("5 seconds"),
        publishDegradation(box, needsCheckout, 3),
        Story.ok({ dispatcherDegradationAccepted: true }),
        Story.drainFcm(),
        Story.expect("Android alerts keep one ID per slot revision", ({ ctx }) => {
          const alerts = fcmMessages(ctx.http.fcmRequests).filter(
            (message) => message.token === "fcm-dispatcher-1",
          );
          expect(alerts).toHaveLength(3);
          expect(alerts[0]?.data).toMatchObject({
            alert_title: "Dispatcher needs attention",
            alert_path: `/threads/${box.id}/${encodeURIComponent(dispatcherThreadId)}`,
          });
          expect(alerts[0]?.data.alert_id).toBe(alerts[1]?.data.alert_id);
          expect(alerts[0]?.data.alert_id).not.toBe(alerts[2]?.data.alert_id);
        }),
        Story.External.clearRecorded("fcm"),
        publishDegradation(box, needsReset, 3, 3, { runId: failedRunId, state: "waiting" }),
        Story.ok({ dispatcherDegradationAccepted: true }),
        publishDegradation(box, needsReset, 4, 4, { runId: failedRunId, state: "waiting" }),
        Story.ok({ dispatcherDegradationAccepted: true }),
        publishDegradation(box, needsReset, 4, 4, { runId: failedRunId, state: "stopped" }),
        Story.ok({ dispatcherDegradationAccepted: true }),
        Story.drainFcm(),
        Story.expect("a failed run keeps one alert per state across slot revisions", ({ ctx }) => {
          // All three waited in one queue batch: only the repeated state is replaced.
          const alerts = fcmMessages(ctx.http.fcmRequests).map(({ data }) => data);
          expect(alerts).toHaveLength(2);
          expect(alerts[1]?.alert_id).not.toBe(alerts[0]?.alert_id);
          expect(alerts[1]?.alert_body).not.toBe(alerts[0]?.alert_body);
        }),
        Story.expect("slot events never become activity rows", ({ ctx }) =>
          Effect.promise(() => ctx.db.select().from(RelaySchema.relayAgentActivityRows)).pipe(
            Effect.map((rows) => expect(rows).toHaveLength(0)),
          ),
        ),
        Story.drainApns(),
        Story.expect("iOS queues one standalone push job per slot revision", (state) => {
          const jobIds = queuedJobIds(state.lastApnsBatch);
          expect(jobIds).toHaveLength(6);
          expect(jobIds[0]).toBe(jobIds[1]);
          expect(jobIds[0]).not.toBe(jobIds[2]);
          const alerts = state.ctx.http.apnsRequests.filter((request) =>
            request.url.includes("apns-dispatcher-1"),
          );
          expect(alerts.length).toBeGreaterThan(0);
          for (const alert of alerts) expect(alert.headers["apns-push-type"]).toBe("alert");
        }),

        // A queued alert for a link revoked before delivery is dropped.
        Story.External.clearRecorded("fcm"),
        Story.advance("5 seconds"),
        publishDegradation(box, needsReset, 4),
        Story.ok({ dispatcherDegradationAccepted: true }),
        Story.User.unlink(alice, box),
        Story.drainFcm(),
        Story.expect("no Android alert after the link is revoked", ({ ctx }) => {
          expect(fcmMessages(ctx.http.fcmRequests)).toHaveLength(0);
        }),
      );
    },
  );
});
