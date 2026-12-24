import { describe, expect, it } from "vite-plus/test";
import { chooseCuts, splitTranscript, type QuestionMark } from "./splitTranscript";

const START = 1_800_000_000_000;

/** `[text, startSeconds, endSeconds]` */
type Word = readonly [string, number, number];

function delivery(words: ReadonlyArray<Word>, text?: string, rawText?: string) {
  const spoken = words.map(([word]) => word).join(" ");
  return {
    text: text ?? spoken,
    rawText: rawText ?? spoken,
    timeline: {
      recordingStartedAtMs: START,
      segments: words.map(([word, start, end]) => ({
        text: word,
        startMs: start * 1_000,
        endMs: end * 1_000,
      })),
    },
    recordingEndedAtMs: START + 60_000,
  };
}
const mark = (questionId: string, seconds: number): QuestionMark => ({
  questionId,
  pressedAt: START + seconds * 1_000,
});
const parts = (...args: Parameters<typeof splitTranscript>) =>
  Object.fromEntries(splitTranscript(...args).textByQuestionId);

/** Speech at one word per 0.3 s, pausing 1 s after each sentence. */
function speech(text: string): Word[] {
  let at = 0.2;
  return text.split(" ").map((word) => {
    const start = at;
    const end = start + 0.25;
    at = end + (/[.?!]$/.test(word) ? 1 : 0.05);
    return [word, start, end] as const;
  });
}
const endOf = (words: ReadonlyArray<Word>, index: number) => words[index]![2];

describe("chooseCuts", () => {
  const segments = (words: ReadonlyArray<Word>) => delivery(words).timeline.segments;

  it("prefers a sentence end to a longer pause, then the longest pause, then the closest gap", () => {
    const words: Word[] = [
      ["one", 0, 0.5],
      ["two.", 0.6, 1],
      ["three", 1.1, 1.5],
      ["four", 2.2, 2.6],
      ["five", 2.7, 3],
    ];
    expect(chooseCuts(segments(words), [1_600])).toEqual([2]);
    const unpunctuated = words.map(([word, a, b]) => [word.replace(".", ""), a, b] as const);
    expect(chooseCuts(segments(unpunctuated), [1_600])).toEqual([3]);
    const even: Word[] = [0, 1, 2, 3, 4].map((i) => [`w${i}`, i * 0.5, i * 0.5 + 0.4] as const);
    expect(chooseCuts(segments(even), [1_050])).toEqual([2]);
  });

  it("uses the nearest gap when none is within reach, never a point inside a word", () => {
    const words: Word[] = [
      ["a", 0, 0.2],
      ["loooong", 0.3, 9],
      ["b", 9.1, 9.3],
    ];
    expect(chooseCuts(segments(words), [4_000])).toEqual([1]);
    expect(chooseCuts(segments(words), [6_000])).toEqual([2]);
  });

  it("keeps two close presses in order", () => {
    const words = speech("Yes. No. Maybe so then.");
    const cuts = chooseCuts(segments(words), [endOf(words, 0) * 1_000, endOf(words, 1) * 1_000]);
    expect(cuts).toEqual([1, 2]);
  });
});

describe("splitTranscript", () => {
  it("gives a single question the whole delivered text, however often it was pressed", () => {
    const words = speech("um use blue.");
    expect(parts(delivery(words, "Use blue."), [mark("q1", 0), mark("q1", 0.5)])).toEqual({
      q1: "Use blue.",
    });
  });

  it("splits the cleaned-up text where the speaker moved on, snapping to the sentence end", () => {
    const words = speech("um use the blue one. for the second uh keep it small.");
    const result = splitTranscript(
      delivery(words, "Use the blue one. For the second, keep it small."),
      // Pressed a little late, after the next sentence had begun.
      [mark("q1", 1), mark("q2", endOf(words, 4) + 1.3)],
    );
    expect(result.mode).toBe("split");
    expect(Object.fromEntries(result.textByQuestionId)).toEqual({
      q1: "Use the blue one.",
      q2: "For the second, keep it small.",
    });
  });

  it("gives the first question speech from before it was pressed", () => {
    const words = speech("Use blue. Keep it small.");
    expect(parts(delivery(words), [mark("q1", 1.5), mark("q2", 1.6)])).toEqual({
      q1: "Use blue.",
      q2: "Keep it small.",
    });
  });

  it("shares the next speech between questions pressed with none in between", () => {
    const words = speech("Use blue. Keep it small.");
    const second = endOf(words, 1) + 0.5;
    expect(parts(delivery(words), [mark("q1", -2), mark("q2", -1), mark("q3", second)])).toEqual({
      q1: "Use blue.",
      q2: "Use blue.",
      q3: "Keep it small.",
    });
  });

  it("leaves a question pressed after the last word unanswered", () => {
    const words = speech("Use blue.");
    expect(parts(delivery(words, "Use blue!"), [mark("q1", 0), mark("q2", 9)])).toEqual({
      q1: "Use blue!",
    });
  });

  it("joins both parts of a question the speaker came back to", () => {
    const words = speech("Use blue. Keep it small. Actually use green.");
    expect(
      parts(delivery(words), [
        mark("q1", 0),
        mark("q2", endOf(words, 1) + 0.4),
        mark("q1", endOf(words, 4) + 0.4),
      ]),
    ).toEqual({ q1: "Use blue.\n\nActually use green.", q2: "Keep it small." });
  });

  it("uses the raw words for every part when one cut does not line up", () => {
    const words = speech("Use blue. Keep it small. Ship on Friday.");
    const marks = [
      mark("q1", 0),
      mark("q2", endOf(words, 1) + 0.4),
      mark("q3", endOf(words, 4) + 0.4),
    ];
    // The rewrite lost the second answer, so only the first cut can be found in it.
    expect(parts(delivery(words, "Use blue. Wholly different ending entirely."), marks)).toEqual({
      q1: "Use blue.",
      q2: "Keep it small.",
      q3: "Ship on Friday.",
    });
  });

  it("splits unspaced scripts exactly", () => {
    const words: Word[] = [
      ["青を", 0, 0.5],
      ["使う。", 0.5, 1],
      ["小さく", 2, 2.5],
      ["する。", 2.5, 3],
    ];
    expect(
      parts(delivery(words, "青を使う。小さくする。", "青を使う。小さくする。"), [
        mark("q1", 0),
        mark("q2", 1.5),
      ]),
    ).toEqual({ q1: "青を使う。", q2: "小さくする。" });
  });

  it("falls back to the timed words when the raw text disagrees with them too", () => {
    const words = speech("alpha beta. gamma delta.");
    expect(
      parts(delivery(words, "nothing alike here", "nor is this"), [
        mark("q1", 0),
        mark("q2", endOf(words, 1) + 0.4),
      ]),
    ).toEqual({ q1: "alpha beta.", q2: "gamma delta." });
  });

  it("gives every question all of it without a timeline", () => {
    const untimed = { ...delivery(speech("Use blue. Keep it small.")), timeline: null };
    const result = splitTranscript(untimed, [mark("q1", 0), mark("q2", 1)]);
    expect(result.mode).toBe("shared");
    expect(Object.fromEntries(result.textByQuestionId)).toEqual({
      q1: "Use blue. Keep it small.",
      q2: "Use blue. Keep it small.",
    });
  });

  it("ignores a press made after an untimed recording had ended", () => {
    const untimed = { ...delivery(speech("Use blue.")), timeline: null };
    expect(parts(untimed, [mark("q1", 0), mark("q2", 63)])).toEqual({ q1: "Use blue." });
  });

  it("returns nothing for an empty transcript", () => {
    expect(parts({ ...delivery([]), text: "  " }, [mark("q1", 0), mark("q2", 1)])).toEqual({});
  });

  it("neither loses nor repeats a word, wherever the presses fall", () => {
    const words = speech(
      "First answer is the blue one. Second we keep it small and simple. Third ship it on Friday. Fourth nothing else to add.",
    );
    const spoken = words.map(([word]) => word);
    const cleaned = spoken.join(" ").replace("the blue one", "the bright blue one");
    const duration = words.at(-1)![2];
    for (const text of [spoken.join(" "), cleaned, "A rewrite with no words in common"]) {
      for (let a = 0.4; a < duration; a += 0.7) {
        for (let b = a + 0.1; b < duration; b += 1.1) {
          const { textByQuestionId } = splitTranscript(delivery(words, text), [
            mark("q1", 0),
            mark("q2", a),
            mark("q3", b),
          ]);
          const joined = [...textByQuestionId.values()];
          // Presses with no words between them share one part, which counts once.
          const once = [...new Set(joined)].join(" ");
          expect([spoken.join(" "), cleaned]).toContain(once);
        }
      }
    }
  });
});
