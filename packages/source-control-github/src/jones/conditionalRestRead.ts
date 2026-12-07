import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as GitHubRequestPolicy from "../server/GitHubRequestPolicy.ts";
import type { GitHubRest, GitHubRestResponse } from "../server/GitHubRest.ts";

/** Enough for the pages of every pull request a server watches at once. */
const VALIDATOR_CAPACITY = 512;
/** A larger body is read again each time instead of being held in memory. */
const VALIDATOR_BODY_LIMIT = 1024 * 1024;

interface Validator {
  readonly etag: string;
  readonly response: GitHubRestResponse;
}

export interface ConditionalRestStats {
  /** Answers GitHub charged against the primary quota. */
  readonly charged: number;
  /** Unchanged answers, which GitHub does not charge. */
  readonly notModified: number;
}

/**
 * Polled GET reads that revalidate with the last ETag: GitHub does not charge a 304, so an
 * unchanged page costs no primary quota. A validator is keyed by the credential that received
 * it, and a read without a usable credential stays unconditional.
 */
export function makeConditionalRestRead(api: Pick<GitHubRest["Service"], "rest" | "credential">) {
  // Insertion order is recency order: a hit is moved to the end, the oldest entry is evicted.
  const validators = new Map<string, Validator>();
  let charged = 0;
  let notModified = 0;

  const remember = (key: string, validator: Validator | undefined) => {
    validators.delete(key);
    if (validator === undefined) return;
    validators.set(key, validator);
    if (validators.size > VALIDATOR_CAPACITY) {
      const oldest = validators.keys().next();
      if (oldest.done !== true) validators.delete(oldest.value);
    }
  };

  const read = Effect.fn("GitHubConditionalRestRead.read")(function* (input: {
    readonly host: string;
    readonly operation: string;
    readonly path: string;
  }) {
    const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
    const credential =
      pinned !== null
        ? Option.some(pinned)
        : yield* api.credential(input.host).pipe(
            Effect.map((held) => ({
              host: input.host,
              token: held.token,
              credentialFingerprint: held.fingerprint,
              ...(held.source === undefined ? {} : { source: held.source }),
            })),
            Effect.option,
          );
    if (Option.isNone(credential)) {
      charged += 1;
      return yield* api.rest(input);
    }
    const key = `${credential.value.credentialFingerprint}\0${input.host.toLowerCase()}\0${input.path}`;
    const previous = validators.get(key);
    const response = yield* api
      .rest({ ...input, ...(previous === undefined ? {} : { ifNoneMatch: previous.etag }) })
      .pipe(Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, credential.value));
    if (response.status === 304 && previous !== undefined) {
      notModified += 1;
      remember(key, previous);
      return previous.response;
    }
    charged += 1;
    const etag = response.headers["etag"]?.trim();
    remember(
      key,
      response.status === 200 &&
        etag !== undefined &&
        etag !== "" &&
        !response.truncated &&
        !response.invalidUtf8 &&
        response.body.length <= VALIDATOR_BODY_LIMIT
        ? { etag, response }
        : undefined,
    );
    return response;
  });

  return {
    read,
    stats: (): ConditionalRestStats => ({ charged, notModified }),
  };
}
