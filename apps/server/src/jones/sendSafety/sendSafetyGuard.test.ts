import { assert, describe, it } from "@effect/vitest";
import * as Arbitrary from "effect/Arbitrary";
import * as Schema from "effect/Schema";

import {
  DICTATION_SETTLE_MS,
  MIN_STALE_PREFIX_LENGTH,
  classifyWrongMessageCorrection,
  evaluateSendSafety,
  normalizeDraftText,
} from "./sendSafetyGuard.ts";
import {
  CORRECTION_CASES,
  NO_CORRECTION as NONE,
  OTHER_THREAD,
  STANDALONE,
  THREAD,
  draftOf,
  replacement,
} from "./sendSafety.testkit.ts";

const SEED = 0x5e_4d21;
const check = (runs: number) => ({ arbitrary: { seed: SEED, runs }, timeout: 20_000 });
const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

describe("classifyWrongMessageCorrection", () => {
  it.each(CORRECTION_CASES)("classifies %j", (text, expected) => {
    assert.deepStrictEqual(classifyWrongMessageCorrection(text), expected);
  });

  const caseVariant = Arbitrary.array(Arbitrary.schema(Schema.Boolean), {
    minLength: 13,
    maxLength: 13,
  });
  const recase = (text: string, flips: ReadonlyArray<boolean>) =>
    [...text]
      .map((char, index) => (flips[index % flips.length] ? char.toUpperCase() : char.toLowerCase()))
      .join("");

  it.prop(
    "ignores capitalization of the phrase",
    [int(0, CORRECTION_CASES.length - 1), caseVariant],
    ([index, flips]) => {
      const [text, expected] = CORRECTION_CASES[index]!;
      const phraseEnd = /^\s*\u200B?wrong\s+message/iu.exec(text)?.[0].length ?? 0;
      const varied = recase(text.slice(0, phraseEnd), flips) + text.slice(phraseEnd);
      assert.deepStrictEqual(classifyWrongMessageCorrection(varied), expected);
    },
    check(500),
  );

  const QUOTES = ['"', "'", "“", "‘", "`", "«", ">", "*", "("];
  it.prop(
    "never treats a quoted or prefixed phrase as a correction",
    [int(0, 8), int(0, CORRECTION_CASES.length - 1)],
    ([quote, index]) => {
      const [text] = CORRECTION_CASES[index]!;
      assert.deepStrictEqual(classifyWrongMessageCorrection(QUOTES[quote]! + text.trim()), NONE);
    },
    check(500),
  );

  const ALPHABET = [..."abcdefghijklmnopqrstuvwxyz ABCXYZ0123456789.,;:!-\u2014\n\t\"'é()"];
  const tail = Arbitrary.map(
    Arbitrary.array(int(0, ALPHABET.length - 1), { maxLength: 40 }),
    (indexes) => indexes.map((index) => ALPHABET[index]!).join(""),
  );
  it.prop(
    "keeps any replacement text after a separated phrase, trimmed",
    [int(0, 5), tail],
    ([separator, text]) => {
      const body = `Run ${text} now`;
      const message = `Wrong message${[". ", ", ", " \u2014 ", "\n", "! ", ": "][separator]!}${body}`;
      assert.deepStrictEqual(classifyWrongMessageCorrection(message), replacement(body));
    },
    check(500),
  );
});

describe("evaluateSendSafety", () => {
  it("allows an ordinary typed draft", () => {
    assert.deepStrictEqual(evaluateSendSafety(draftOf()), {
      decision: "allow",
      correction: NONE,
    });
  });

  it("refuses a draft composed in one thread and aimed at another, whatever else it holds", () => {
    for (const draft of [
      draftOf({ composerThreadId: OTHER_THREAD }),
      draftOf({ composerThreadId: OTHER_THREAD, text: "" }),
      draftOf({ targetThreadId: OTHER_THREAD, text: "Wrong message." }),
      draftOf({ composerThreadId: OTHER_THREAD, hasTrailingDictationMarker: true }),
    ]) {
      const verdict = evaluateSendSafety(draft);
      assert.strictEqual(verdict.decision, "refuse");
      assert.deepStrictEqual(verdict.decision === "refuse" && verdict.reasons, [
        "cross_thread_mismatch",
      ]);
    }
  });

  it("refuses a draft with a missing thread on either side", () => {
    for (const draft of [
      draftOf({ targetThreadId: "" }),
      draftOf({ composerThreadId: "  " }),
      draftOf({ targetThreadId: "", composerThreadId: "" }),
    ]) {
      assert.deepStrictEqual(evaluateSendSafety(draft), {
        decision: "refuse",
        reasons: ["missing_thread"],
        correction: NONE,
      });
    }
  });

  it("holds an empty draft without letting it be confirmed, unless it carries attachments", () => {
    for (const text of ["", "   ", "\n\t", "\u200B\u200D\uFEFF", " \u2060 \u00AD "]) {
      assert.deepStrictEqual(evaluateSendSafety(draftOf({ text })), {
        decision: "hold",
        reasons: ["empty_draft"],
        confirmable: false,
        correction: NONE,
      });
      assert.strictEqual(
        evaluateSendSafety(draftOf({ text, attachmentCount: 2 })).decision,
        "allow",
      );
      for (const attachmentCount of [0, -1, Number.NaN, 1.5]) {
        assert.strictEqual(evaluateSendSafety(draftOf({ text, attachmentCount })).decision, "hold");
      }
    }
  });

  it("holds dictation that has not delivered its final result", () => {
    const pending = evaluateSendSafety(
      draftOf({ origin: "dictated", text: "Run the", msSinceLastDictationFinal: null }),
    );
    assert.deepStrictEqual(pending, {
      decision: "hold",
      reasons: ["dictation_incomplete"],
      confirmable: true,
      correction: NONE,
    });
    const marked = evaluateSendSafety(
      draftOf({
        origin: "typed",
        hasTrailingDictationMarker: true,
        msSinceLastDictationFinal: 9_000,
      }),
    );
    assert.deepStrictEqual(marked.decision === "hold" && marked.reasons, ["dictation_incomplete"]);
  });

  it("holds dictation inside the settle window, exactly up to its last millisecond", () => {
    const at = (msSinceLastDictationFinal: number) =>
      evaluateSendSafety(draftOf({ origin: "dictated", msSinceLastDictationFinal }));
    const last = at(DICTATION_SETTLE_MS - 1);
    assert.deepStrictEqual(last.decision === "hold" && last.reasons, ["dictation_settling"]);
    assert.strictEqual(at(0).decision, "hold");
    assert.strictEqual(at(DICTATION_SETTLE_MS).decision, "allow");
    assert.strictEqual(at(DICTATION_SETTLE_MS + 1).decision, "allow");
  });

  it("holds when the dictation clock cannot be trusted", () => {
    for (const msSinceLastDictationFinal of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const verdict = evaluateSendSafety(
        draftOf({ origin: "dictated", msSinceLastDictationFinal }),
      );
      assert.deepStrictEqual(verdict.decision === "hold" && verdict.reasons, [
        "dictation_clock_unknown",
      ]);
    }
  });

  it("holds a composer still holding the message it last sent", () => {
    const previous = "Please merge the pull request now";
    const repeat = evaluateSendSafety(draftOf({ text: previous, previousDraftPrefix: previous }));
    assert.deepStrictEqual(repeat, {
      decision: "hold",
      reasons: ["stale_composer_repeat"],
      confirmable: true,
      correction: NONE,
    });
    // Speech-to-text appended the new message to the one left in the composer.
    const appended = evaluateSendSafety(
      draftOf({
        text: `${previous}  Wrong message. Hold the merge.`,
        previousDraftPrefix: ` ${previous}\n`,
        origin: "dictated",
        msSinceLastDictationFinal: 2_000,
      }),
    );
    assert.deepStrictEqual(appended.decision === "hold" && appended.reasons, [
      "stale_composer_prefix",
    ]);
    assert.deepStrictEqual(appended.correction, NONE);
  });

  it("lets short repeats and unrelated drafts through", () => {
    assert.strictEqual(
      evaluateSendSafety(draftOf({ text: "continue", previousDraftPrefix: "continue" })).decision,
      "allow",
    );
    const short = "x".repeat(MIN_STALE_PREFIX_LENGTH - 1);
    assert.strictEqual(
      evaluateSendSafety(draftOf({ text: short, previousDraftPrefix: short })).decision,
      "allow",
    );
    assert.strictEqual(
      evaluateSendSafety(
        draftOf({ text: "Check the logs", previousDraftPrefix: "Please merge the pull request" }),
      ).decision,
      "allow",
    );
  });

  it("reports a correction, and holds a client correction flag the text does not confirm", () => {
    assert.deepStrictEqual(evaluateSendSafety(draftOf({ text: "Wrong message." })), {
      decision: "allow",
      correction: STANDALONE,
    });
    assert.deepStrictEqual(
      evaluateSendSafety(
        draftOf({ text: "Wrong message. Check CI.", hasWrongMessageCorrectionPrefix: true }),
      ),
      { decision: "allow", correction: replacement("Check CI.") },
    );
    assert.deepStrictEqual(evaluateSendSafety(draftOf({ hasWrongMessageCorrectionPrefix: true })), {
      decision: "hold",
      reasons: ["correction_signal_mismatch"],
      confirmable: true,
      correction: NONE,
    });
  });

  it("collects every hold reason, and only empty drafts are not confirmable", () => {
    const verdict = evaluateSendSafety(
      draftOf({
        text: " ",
        origin: "dictated",
        msSinceLastDictationFinal: 10,
        hasTrailingDictationMarker: true,
        hasWrongMessageCorrectionPrefix: true,
      }),
    );
    assert.deepStrictEqual(verdict, {
      decision: "hold",
      reasons: [
        "empty_draft",
        "dictation_incomplete",
        "dictation_settling",
        "correction_signal_mismatch",
      ],
      confirmable: false,
      correction: NONE,
    });
  });

  it("normalizes width, invisible characters and whitespace", () => {
    assert.strictEqual(
      normalizeDraftText("\uFF37rong\u200B  message\n\tnow "),
      "Wrong message now",
    );
  });

  it.prop(
    "refuses every draft whose composer and target threads differ",
    [
      Arbitrary.schema(Schema.String),
      Arbitrary.schema(Schema.String.check(Schema.isMinLength(1))),
      Arbitrary.schema(Schema.Boolean),
    ],
    ([text, suffix, marker]) => {
      const composerThreadId = `${THREAD}${suffix}`;
      const verdict = evaluateSendSafety(
        draftOf({ text, composerThreadId, hasTrailingDictationMarker: marker }),
      );
      assert.strictEqual(verdict.decision, "refuse");
    },
    check(500),
  );
});
