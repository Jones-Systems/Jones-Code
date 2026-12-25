import { HistoryMirrorRefusal } from "@t3tools/contracts/jones/historyMirror";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { LINK_EXPIRES_AT_HEADER } from "../../mcp/McpInvocationContext.ts";
import type { PeerLinks, ResolvedPeerLink } from "../../peer/PeerLinks.ts";
import { recordLinkRenewal } from "../peerTransport/linkRenewal.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export type PeerPostOutcome<A> =
  | { readonly _tag: "ok"; readonly value: A; readonly linkExpiresAt: string | undefined }
  /** The peer answered and refused; it is online. */
  | {
      readonly _tag: "refused";
      readonly status: number;
      readonly code: HistoryMirrorRefusal["code"] | "unknown";
      readonly message: string;
    }
  /** Nothing usable came back: offline, timed out, or an answer we could not read. */
  | { readonly _tag: "unreachable"; readonly message: string };

const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(HistoryMirrorRefusal));

// oxlint-disable-next-line effecttsgo/prefer-schema-tagged-error -- legacy Jones error class predates schema tagged errors
class ResponseTooLarge extends Data.TaggedError("HistoryMirrorResponseTooLarge")<{}> {}

const readBody = <E>(stream: Stream.Stream<Uint8Array, E>, limit: number) =>
  stream.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Buffer[], bytes: 0 }),
      (body, chunk) => {
        body.bytes += chunk.length;
        if (body.bytes > limit) return Effect.fail(new ResponseTooLarge());
        body.chunks.push(Buffer.from(chunk));
        return Effect.succeed(body);
      },
    ),
    Effect.map(({ chunks, bytes }) => Buffer.concat(chunks, bytes).toString("utf8")),
  );

/**
 * POSTs JSON to a linked peer's history-mirror route with the link's bearer token, and keeps the
 * later end its answer gives the link. A mirror whose link expires purges its replica, and
 * syncing can be the only use a link gets.
 */
export const postPeer = <A>(
  http: HttpClient.HttpClient,
  links: Pick<PeerLinks["Service"], "recordExpiry">,
  link: Pick<ResolvedPeerLink, "link" | "generation" | "url" | "token">,
  route: string,
  body: unknown,
  success: Schema.Decoder<A>,
  options: {
    readonly maxBytes: number;
    readonly timeout: number;
    /** Replaces decoding the answer with `success` in one go. */
    readonly decode?: (text: string) => Effect.Effect<Option.Option<A>>;
    /** The size of an accepted answer, and the time from sending the request to having all of it. */
    readonly onAnswer?: (bytes: number, waitMs: number) => void;
  },
): Effect.Effect<PeerPostOutcome<A>> =>
  Effect.suspend(() => {
    const sentAt = performance.now();
    return http
      .execute(
        HttpClientRequest.post(link.url + route).pipe(
          HttpClientRequest.setHeaders({
            authorization: "Bearer " + link.token,
            accept: "application/json",
          }),
          HttpClientRequest.setBody(HttpBody.text(encodeJson(body), "application/json")),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            const text = yield* readBody(response.stream, options.maxBytes);
            if (response.status === 200) {
              options.onAnswer?.(Buffer.byteLength(text, "utf8"), performance.now() - sentAt);
              const decoded =
                options.decode === undefined
                  ? Schema.decodeOption(Schema.fromJsonString(success))(text)
                  : yield* options.decode(text);
              if (decoded._tag === "None")
                return {
                  _tag: "unreachable",
                  message: "The peer answered in an unexpected shape.",
                } as const;
              const expiry = response.headers[LINK_EXPIRES_AT_HEADER];
              return { _tag: "ok", value: decoded.value, linkExpiresAt: expiry } as const;
            }
            const refusal = decodeRefusal(text);
            return {
              _tag: "refused",
              status: response.status,
              code: refusal._tag === "Some" ? refusal.value.code : "unknown",
              message:
                refusal._tag === "Some"
                  ? refusal.value.message.slice(0, 512)
                  : `The peer refused with status ${response.status}.`,
            } as const;
          }),
        ),
        Effect.timeoutOrElse({
          duration: options.timeout,
          orElse: () =>
            Effect.succeed({
              _tag: "unreachable",
              message: "The peer did not answer in time.",
            } as const),
        }),
        Effect.orElseSucceed(
          () => ({ _tag: "unreachable", message: "The peer could not be reached." }) as const,
        ),
        Effect.tap((outcome) =>
          outcome._tag === "ok"
            ? recordLinkRenewal(links, link, outcome.linkExpiresAt)
            : Effect.void,
        ),
      );
  });
