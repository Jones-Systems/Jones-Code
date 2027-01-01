import type {
  SuperwhisperDeliveryPayload,
  SuperwhisperTimeline,
} from "@t3tools/contracts/jones/superwhisper";

/** The question the speaker turned to, and when. Marks are kept in the order they were pressed. */
export interface QuestionMark {
  readonly questionId: string;
  /** Epoch milliseconds. */
  readonly pressedAt: number;
}

export interface TranscriptSplit {
  /** Each question's text in spoken order. A question the recording says nothing for is absent. */
  readonly textByQuestionId: ReadonlyMap<string, string>;
  /**
   * `shared`: the recording could not be split, so every question has the whole transcript.
   * `unverified`: some words may belong to another marked question.
   */
  readonly mode: "whole" | "split" | "shared" | "unverified";
}

type Segment = SuperwhisperTimeline["segments"][number];

const SNAP_WINDOW_MS = 1_500;
// The WAV's last write can trail the audio slightly; a press after this answers nothing.
const AFTER_END_TOLERANCE_MS = 1_000;
const PART_SEPARATOR = "\n\n";

const SENTENCE_END = /[.!?…。！？]["'”’»)\]]*$/u;

/**
 * Chooses the word gap for each press after the first. Gap `k` lies before word `k`, so a cut is
 * never inside a word: 0 precedes all speech and `segments.length` follows it.
 */
export function chooseCuts(
  segments: ReadonlyArray<Segment>,
  offsets: ReadonlyArray<number>,
): number[] {
  const count = segments.length;
  const gaps = Array.from({ length: count + 1 }, (_, gap) => ({
    gap,
    from: gap === 0 ? Number.NEGATIVE_INFINITY : segments[gap - 1]!.endMs,
    to: gap === count ? Number.POSITIVE_INFINITY : segments[gap]!.startMs,
  }));
  // Words can overlap slightly, which leaves an empty interval at the boundary between them.
  const distance = ({ from, to }: (typeof gaps)[number], offset: number) =>
    Math.max(0, Math.min(from, to) - offset, offset - Math.max(from, to));

  let earliest = 0;
  return offsets.map((offset, index) => {
    // A press before any speech, or after all of it, is exact: there is no word to protect.
    if (offset <= segments[0]!.startMs) return earliest;
    if (offset >= segments[count - 1]!.endMs) return (earliest = count);
    // Two presses never compete for the same gap while there is speech between them.
    const previous = offsets[index - 1];
    const next = offsets[index + 1];
    const low = Math.max(
      offset - SNAP_WINDOW_MS,
      previous === undefined ? Number.NEGATIVE_INFINITY : (previous + offset) / 2,
    );
    const high = Math.min(
      offset + SNAP_WINDOW_MS,
      next === undefined ? Number.POSITIVE_INFINITY : (offset + next) / 2,
    );
    const allowed = gaps.slice(earliest);
    const nearby = allowed.filter(
      ({ from, to }) => Math.max(from, to) >= low && Math.min(from, to) <= high,
    );
    const pause = ({ gap, from, to }: (typeof gaps)[number]) =>
      gap === 0 || gap === count ? 0 : Math.max(0, to - from);
    const endsSentence = ({ gap }: (typeof gaps)[number]) =>
      gap > 0 && SENTENCE_END.test(segments[gap - 1]!.text.trim());
    const closest = (left: (typeof gaps)[number], right: (typeof gaps)[number]) =>
      distance(left, offset) - distance(right, offset);
    const best =
      nearby.toSorted(
        (left, right) =>
          Number(endsSentence(right)) - Number(endsSentence(left)) ||
          pause(right) - pause(left) ||
          closest(left, right),
      )[0] ?? allowed.toSorted(closest)[0]!;
    return (earliest = best.gap);
  });
}

interface Token {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

function tokenize(text: string): Token[] {
  return [...text.matchAll(/\S+/gu)].flatMap((match) => {
    const word = match[0]
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
    return word ? [{ word, start: match.index, end: match.index + match[0].length }] : [];
  });
}

/** Cuts text made of exactly the spoken characters, spacing aside, including unspaced scripts. */
function cutExactly(
  text: string,
  segments: ReadonlyArray<Segment>,
  cuts: ReadonlyArray<number>,
): number[] | null {
  const compact = (value: string) => value.replace(/\s+/gu, "");
  if (compact(text) !== compact(segments.map((segment) => segment.text).join(""))) return null;
  const lengths = segments.map((segment) => compact(segment.text).length);
  return cuts.map((cut) => {
    let remaining = lengths.slice(0, cut).reduce((total, length) => total + length, 0);
    let position = 0;
    while (remaining > 0) {
      if (!/\s/u.test(text[position]!)) remaining -= 1;
      position += 1;
    }
    return position;
  });
}

// Bounds the alignment table; a longer recording falls back to its raw words.
const MAX_ALIGNMENT_CELLS = 16_000_000;
const CONFIDENCE_WORDS = 6;
const MAX_ANCHOR_DISTANCE = 3;

/** Spoken word index → target word index, for the longest common run of words in order. */
function alignWords(spoken: ReadonlyArray<Token>, target: ReadonlyArray<Token>): number[] | null {
  const rows = spoken.length;
  const columns = target.length;
  if (rows * columns > MAX_ALIGNMENT_CELLS) return null;
  const width = columns + 1;
  const lengths = new Uint16Array((rows + 1) * width);
  for (let row = rows - 1; row >= 0; row--) {
    for (let column = columns - 1; column >= 0; column--) {
      lengths[row * width + column] =
        spoken[row]!.word === target[column]!.word
          ? lengths[(row + 1) * width + column + 1]! + 1
          : Math.max(lengths[(row + 1) * width + column]!, lengths[row * width + column + 1]!);
    }
  }
  const matches = Array.from({ length: rows }, () => -1);
  for (let row = 0, column = 0; row < rows && column < columns;) {
    if (spoken[row]!.word === target[column]!.word) matches[row++] = column++;
    else if (lengths[(row + 1) * width + column]! >= lengths[row * width + column + 1]!) row++;
    else column++;
  }
  return matches;
}

/** Finds the cuts in a rewritten transcript, or null when the words around one do not line up. */
function cutByAlignment(
  text: string,
  segments: ReadonlyArray<Segment>,
  cuts: ReadonlyArray<number>,
): number[] | null {
  const target = tokenize(text);
  // Counts of spoken words before each segment, since a segment can hold none or several.
  const wordsBefore = [0];
  const spoken = segments.flatMap((segment, index) => {
    const tokens = tokenize(segment.text);
    wordsBefore.push(wordsBefore[index]! + tokens.length);
    return tokens;
  });
  const matches = alignWords(spoken, target);
  if (matches === null) return null;

  const positions: number[] = [];
  for (const cut of cuts) {
    if (cut === 0 || cut === segments.length) {
      positions.push(cut === 0 ? 0 : text.length);
      continue;
    }
    const at = wordsBefore[cut]!;
    const before = matches.slice(Math.max(0, at - CONFIDENCE_WORDS), at);
    const after = matches.slice(at, at + CONFIDENCE_WORDS);
    const matched = (side: number[]) => side.filter((match) => match >= 0).length;
    const left = before.findLastIndex((match) => match >= 0);
    const right = after.findIndex((match) => match >= 0);
    if (
      left < 0 ||
      right < 0 ||
      before.length - left > MAX_ANCHOR_DISTANCE ||
      right + 1 > MAX_ANCHOR_DISTANCE ||
      matched(before) * 2 < before.length ||
      matched(after) * 2 < after.length
    ) {
      return null;
    }
    const last = before[left]!;
    const next = after[right]!;
    // Words the rewrite added between the anchors belong to neither side for certain.
    if (next - last - 1 > MAX_ANCHOR_DISTANCE) return null;
    let boundary = last;
    for (let index = last; index < next; index++) {
      if (SENTENCE_END.test(text.slice(target[index]!.start, target[index]!.end))) boundary = index;
    }
    positions.push(target[boundary]!.end);
  }
  return positions;
}

/**
 * Cuts the transcript where the speaker moved to another question. All parts come from one
 * version of the text, the cleaned-up one when its words line up at every cut, so nothing said is
 * lost or repeated between questions that do not share it.
 */
export function splitTranscript(
  delivery: Pick<
    SuperwhisperDeliveryPayload,
    "text" | "rawText" | "timeline" | "recordingEndedAtMs"
  >,
  pressed: ReadonlyArray<QuestionMark>,
): TranscriptSplit {
  const text = delivery.text.trim();
  const first = pressed[0];
  if (first === undefined || text.length === 0)
    return { textByQuestionId: new Map(), mode: "whole" };
  const share = (questionIds: Iterable<string>, mode: TranscriptSplit["mode"]) => ({
    textByQuestionId: new Map([...questionIds].map((questionId) => [questionId, text])),
    mode,
  });
  if (pressed.every(({ questionId }) => questionId === first.questionId))
    return share([first.questionId], "whole");

  const segments = (delivery.timeline?.segments ?? []).filter(({ text: word }) => word.trim());
  const startedAt = delivery.timeline?.recordingStartedAtMs;
  if (
    startedAt === undefined ||
    segments.length === 0 ||
    segments.some(
      (segment, i) =>
        segment.endMs < segment.startMs || (i > 0 && segment.startMs < segments[i - 1]!.startMs),
    )
  ) {
    const endedAt = delivery.recordingEndedAtMs ?? Number.POSITIVE_INFINITY;
    const during = pressed.filter(
      (mark, index) => index === 0 || mark.pressedAt <= endedAt + AFTER_END_TOLERANCE_MS,
    );
    const questionIds = new Set(during.map(({ questionId }) => questionId));
    return share(questionIds, questionIds.size > 1 ? "shared" : "whole");
  }

  // The first question owns everything from the start, including speech before it was pressed.
  const cuts = [
    0,
    ...chooseCuts(
      segments,
      pressed.slice(1).map(({ pressedAt }) => pressedAt - startedAt),
    ),
  ];
  // Questions pressed with no speech between them share what is said next.
  const rangesByQuestionId = new Map<string, Array<{ from: number; to: number }>>();
  pressed.forEach(({ questionId }, index) => {
    const from = cuts[index]!;
    const to = cuts.slice(index + 1).find((cut) => cut > from) ?? segments.length;
    if (from >= to) return;
    const ranges = rangesByQuestionId.get(questionId) ?? [];
    rangesByQuestionId.set(questionId, ranges);
    const previous = ranges.at(-1);
    if (previous && from <= previous.to) previous.to = Math.max(previous.to, to);
    else ranges.push({ from, to });
  });

  const bounds = [...new Set([0, ...cuts, segments.length])];
  const build = (source: string, positions: ReadonlyArray<number> | null) => {
    if (positions === null) return null;
    const positionOf = new Map(bounds.map((cut, index) => [cut, positions[index]!]));
    const parts = new Map(
      [...rangesByQuestionId].map(([questionId, ranges]) => [
        questionId,
        ranges.map(({ from, to }) => source.slice(positionOf.get(from), positionOf.get(to)).trim()),
      ]),
    );
    // An empty part means the rewrite dropped everything said for that question.
    if ([...parts.values()].some((texts) => texts.some((part) => part.length === 0))) return null;
    return new Map(
      [...parts].map(([questionId, texts]) => [questionId, texts.join(PART_SEPARATOR)]),
    );
  };
  const cutText = (source: string) =>
    build(source, cutExactly(source, segments, bounds)) ??
    build(source, cutByAlignment(source, segments, bounds));
  const words = segments.map((segment) => segment.text.trim());
  const spoken = words.join(" ");
  const aligned = cutText(text) ?? cutText(delivery.rawText.trim());
  const textByQuestionId =
    aligned ??
    build(
      spoken,
      bounds.map((cut) => words.slice(0, cut).join(" ").length),
    )!;
  return {
    textByQuestionId,
    // Presses with no speech between them share what is said next. After the last word there is
    // nothing left to share.
    mode:
      aligned && cuts.every((cut, i) => cut === segments.length || cuts.indexOf(cut) === i)
        ? "split"
        : "unverified",
  };
}
