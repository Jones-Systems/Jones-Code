import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
} from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("releases an unread HTTP error body without changing the status failure", () =>
    Effect.gen(function* () {
      const url = "https://a.test/api/auth/session";
      const response = new Response(
        new ReadableStream({
          cancel() {
            throw new Error("cleanup failed");
          },
        }),
        { status: 401 },
      );
      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, response)),
      ).pipe(HttpClient.filterStatusOk);
      const error = yield* Effect.flip(executeEnvironmentHttpRequest(url, 1000, client.get(url)));
      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
        requestUrl: url,
        status: 401,
      });
      expect(error.message).toBe(
        `Remote environment endpoint ${url} returned undeclared status 401.`,
      );
      expect(response.bodyUsed).toBe(true);
    }),
  );

  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );
});
