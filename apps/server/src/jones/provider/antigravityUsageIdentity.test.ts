import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";

import {
  antigravityUsageFingerprint,
  type AntigravityUsageIdentityScope,
} from "./antigravityUsageIdentity.ts";

const personal = { authMethod: "oauth-personal", gcpProject: "", gcpLocation: "" } as const;
const business = {
  authMethod: "oauth-business",
  gcpProject: "project-a",
  gcpLocation: "us",
} as const;
const jwt = (claims: object) =>
  [
    Base64Url.encode(JSON.stringify({ alg: "RS256" })),
    Base64Url.encode(JSON.stringify(claims)),
    Base64Url.encode("synthetic signature"),
  ].join(".");
const identity = (token: object, scope: AntigravityUsageIdentityScope = personal) =>
  antigravityUsageFingerprint(JSON.stringify(token), scope);

describe("Antigravity usage fingerprints", () => {
  it.layer(NodeCrypto.layer)((it) => {
    it.effect("binds a Google subject ahead of the stored address and survives renewal", () =>
      Effect.gen(function* () {
        const claims = { iss: "https://accounts.google.com", sub: "subject-a", hd: "a.example" };
        const original = yield* identity({
          id_token: jwt(claims),
          id_token_email: "old@example.test",
          access_token: "old",
        });
        const renewed = yield* identity({
          id_token: jwt({ ...claims, iss: "accounts.google.com", exp: 100 }),
          id_token_email: "new@example.test",
          access_token: "new",
          refresh_token: "rotated",
        });
        expect(original).toMatch(/^antigravity:v1:[0-9a-f]{64}$/);
        expect(renewed).toBe(original);
        expect(yield* identity({ id_token: jwt({ ...claims, sub: "subject-b" }) })).not.toBe(
          original,
        );
        expect(yield* identity({ id_token: jwt(claims) }, business)).not.toBe(original);
        const scoped = yield* identity({ id_token: jwt(claims) }, business);
        expect(
          yield* identity({ id_token: jwt({ ...claims, hd: "b.example" }) }, business),
        ).not.toBe(scoped);
        expect(
          yield* identity({ id_token: jwt(claims) }, { ...business, gcpProject: "project-b" }),
        ).not.toBe(scoped);
      }),
    );

    it.effect("uses the provider-recorded address when the Google subject is unavailable", () =>
      Effect.gen(function* () {
        const old = yield* identity({
          id_token_email: "  Synthetic@Example.Test ",
          access_token: "old",
          refresh_token: "old refresh",
        });
        const renewed = yield* identity({
          id_token: "not-a-jwt",
          id_token_email: "synthetic@example.test",
          access_token: "new",
          refresh_token: "new refresh",
        });
        expect(old).toMatch(/^antigravity:v1:[0-9a-f]{64}$/);
        expect(renewed).toBe(old);
        expect(yield* identity({ id_token_email: "someone-else@example.test" })).not.toBe(old);
        expect(yield* identity({ id_token_email: "synthetic@example.test" }, business)).not.toBe(
          old,
        );
        expect(
          yield* identity(
            { id_token_email: "synthetic@example.test" },
            {
              ...business,
              gcpProject: "",
            },
          ),
        ).toBeUndefined();
      }),
    );

    it.effect(
      "ignores unknown JWT issuers, missing subjects, unrelated fields and malformed JSON",
      () =>
        Effect.gen(function* () {
          for (const token of [
            { id_token: jwt({ iss: "https://example.test", sub: "subject-a" }) },
            { id_token: jwt({ iss: "accounts.google.com", sub: "   " }) },
            { id_token: jwt({ sub: "subject-a" }) },
            { id_token: 42, id_token_email: "not an email" },
            {
              id_token_email: "",
              email: "synthetic@example.test",
              access_token: "old",
              refresh_token: "rotated",
            },
          ]) {
            expect(yield* identity(token)).toBeUndefined();
          }
          expect(yield* antigravityUsageFingerprint("{", personal)).toBeUndefined();
        }),
    );
  });
});
