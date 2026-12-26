import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A review failed halfway, and some of its comments could not be deleted again. */
export class ReviewPartlyPostedError extends Schema.TaggedError<ReviewPartlyPostedError>()(
  "ReviewPartlyPostedError",
  {
    host: Schema.String,
    left: Schema.Int,
    reason: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get detail(): string {
    const comments = this.left === 1 ? "1 comment" : `${this.left} comments`;
    return `${this.reason} ${comments} of this review stayed on ${this.host}. Delete them there before you submit it again.`;
  }

  override get message(): string {
    return `A review was posted only in part: ${this.detail}`;
  }
}

/**
 * Posts a review to a host without pending reviews, which takes it as one request per comment.
 * When one of them fails, the comments already posted are deleted, so that submitting the review
 * again does not post them twice.
 */
export const replayReview = <E extends { readonly message: string }, E2>(input: {
  readonly host: string;
  /** Calls `posted` with each new comment's id, or null when the host's answer named none. */
  readonly post: (posted: (id: number | null) => void) => Effect.Effect<void, E>;
  readonly remove: (id: number) => Effect.Effect<unknown, E2>;
}): Effect.Effect<void, E | ReviewPartlyPostedError> =>
  Effect.suspend(() => {
    const ids: Array<number | null> = [];
    const takeBack = Effect.suspend(() =>
      Effect.forEach(ids, (id) =>
        id === null
          ? Effect.succeed(1)
          : input.remove(id).pipe(
              Effect.as(0),
              Effect.orElseSucceed(() => 1),
            ),
      ),
    ).pipe(Effect.map((left) => left.reduce((sum, count) => sum + count, 0)));
    return input
      .post((id) => void ids.push(id))
      .pipe(
        Effect.onInterrupt(() => takeBack),
        Effect.catch((cause) =>
          takeBack.pipe(
            Effect.flatMap((left) =>
              Effect.fail(
                left === 0
                  ? cause
                  : new ReviewPartlyPostedError({
                      host: input.host,
                      left,
                      reason:
                        "detail" in cause && typeof cause.detail === "string"
                          ? cause.detail
                          : cause.message,
                      cause,
                    }),
              ),
            ),
          ),
        ),
      );
  });
