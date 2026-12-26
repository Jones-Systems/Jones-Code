import { AuthAdministrativeScopes } from "@t3tools/contracts/auth";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ManagedRelay from "../../src/relay/managedRelay.ts";
import { fetchRemoteSessionState } from "../../src/authorization/remote.ts";
import { expectStep } from "../../testkit/story/Actors.ts";
import type { HostRef, StoryStep } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";

const { Onboarding } = Story;

const renewingHost = (id: string) =>
  Story.Host.define(id, {
    label: "Jones Pairing Box",
    httpBaseUrl: "https://jones-pairing.example.test",
    dpopEnabled: true,
    capabilities: { repositoryIdentity: true, connectionProbe: true, accessTokenRenewal: true },
  });

const expectTokenExchangeProof = (ref: HostRef, proof: "present" | "absent"): StoryStep =>
  expectStep(`verify /oauth/token DPoP proof is ${proof} on ${ref.environmentId}`, (state) => {
    const exchanges = state.host(ref).httpRequests.filter((r) => r.pathname === "/oauth/token");
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]?.headers.dpop !== undefined).toBe(proof === "present");
  });

const expectSessionScopes = (ref: HostRef, scopes: ReadonlyArray<string>): StoryStep =>
  expectStep(`verify paired session scopes on ${ref.environmentId}`, (state) =>
    Effect.gen(function* () {
      const credential = Array.from(state.storage.credentials.values())[0];
      if (credential?._tag !== "BearerConnectionCredential") {
        throw new Error("Expected the pairing to store a bearer credential");
      }
      const session = yield* fetchRemoteSessionState({
        httpBaseUrl: state.host(ref).httpBaseUrl,
        bearerToken: credential.token,
      }).pipe(Effect.provide(state.runtimeContext()));
      expect(session.authenticated).toBe(true);
      expect(session.scopes).toEqual(scopes);
    }),
  );

const failingSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("device-key"),
    createProof: Effect.fn("JonesOnboardingStory.failingSigner.createProof")(function* (proof) {
      return yield* new ManagedRelay.ManagedRelayDpopProofCreationError({
        method: proof.method,
        url: proof.url,
        cause: new Error("Test signing failure"),
      });
    }),
  }),
) as Layer.Layer<never>;

describe("Spec: Jones pairing keeps administrative grants and survives signing failures", () => {
  it.effect("preserves an administrative grant when pairing a remote environment", () => {
    const host = Story.Host.define("env-jones-admin-pair", {
      label: "Jones Admin Box",
      httpBaseUrl: "https://jones-admin.example.test",
      pairingTokens: { "admin-code": { scopes: AuthAdministrativeScopes } },
    });
    return Story.make({ name: "jones-admin-pairing", hosts: [host] })(
      Story.Client.pair(host, { pairingCode: "admin-code" }),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Onboarding.expectTokenExchangeRequest(host, { subjectToken: "admin-code", omitScope: true }),
      Onboarding.expectStorage(host, { credential: { tag: "BearerConnectionCredential" } }),
      expectSessionScopes(host, AuthAdministrativeScopes),
    );
  });

  it.effect("pairs a renewing host as DPoP when the device can sign", () => {
    const host = renewingHost("env-jones-dpop-pair");
    return Story.make({ name: "jones-dpop-pairing", hosts: [host] })(
      Story.Client.pair(host, { pairingCode: "dpop-code" }),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Onboarding.expectStorage(host, { credential: { tag: "DpopConnectionCredential" } }),
      expectTokenExchangeProof(host, "present"),
    );
  });

  it.effect("keeps the pairing code for bearer when the device fails to sign", () => {
    const host = renewingHost("env-jones-unsigned-pair");
    return Story.make({
      name: "jones-unsigned-pairing",
      hosts: [host],
      withDpopSigner: false,
      extraLayer: failingSigner,
    })(
      Story.Client.pair(host, { pairingCode: "unsigned-code" }),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Onboarding.expectStorage(host, { credential: { tag: "BearerConnectionCredential" } }),
      expectTokenExchangeProof(host, "absent"),
    );
  });
});
