/* oxlint-disable t3code/no-mock-soup-in-tests -- Only a stand-in can date a folder, and receive events, in simulated time. */
// oxlint-disable effecttsgo/node-builtin-import -- The simulated recordings are real files with set modification times.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { makeDesktopSuperwhisperService } from "./DesktopSuperwhisperService.ts";
import * as MetaParser from "./metaParser.ts";
import { findRetry, isImportedRecording, type RetryCandidate } from "./retranscription.ts";
import { EARLY_META, wav } from "./superwhisperFixtures.ts";

const START = 1_800_000_000_000;
const STEP_MS = 2_000;
const FORMAT_MS = 4_500;

/** A small seeded generator (mulberry32), so a failing session can be replayed. */
function seeded(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (share: number) => next() < share,
    between: (from: number, to: number) => from + Math.floor(next() * (to - from)),
  };
}

interface Dictation {
  /** Also the words that are spoken. */
  readonly id: string;
  readonly startMs: number;
  readonly seconds: number;
  readonly transcribeMs?: number;
  readonly firstFileSeconds?: number;
  /** When Jarvis imports it, whatever else is going on. Otherwise it waits until all is idle. */
  readonly importAtMs?: number | undefined;
  readonly importDelayMs?: number;
  /** How long the import's folder stays empty. */
  readonly importEmptyMs?: number;
  /** One that failed is finished at once, without any words. */
  readonly cancelled?: "left" | "deleted" | "failed" | undefined;
  /** Whether Superwhisper first leaves an empty folder behind. */
  readonly stray?: boolean;
  /** Whether the sizes in the audio's header stay empty until the recording stops. */
  readonly openHeader?: boolean;
  readonly formatted?: boolean;
  readonly pause?: { readonly atSeconds: number; readonly ms: number };
}
interface SimulatedFolder {
  readonly id: string;
  mtimeMs: number;
  wavMtimeMs: number | null;
  finished: boolean;
}
const endOf = ({ startMs, seconds }: Dictation) => startMs + seconds * 1_000 + 300;
const doneAt = (dictation: Dictation) => endOf(dictation) + (dictation.transcribeMs ?? 2_000);

/**
 * Superwhisper, Jarvis and the capture service on one simulated clock. Superwhisper writes as it was
 * measured to: its first files after 8 to 17 s, the audio every 15 s, and the transcript in one write.
 */
const makeSession = Effect.fnUntraced(function* (jarvisStartsMs = 0) {
  const fs = yield* FileSystem.FileSystem;
  const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "jones-superwhisper-session-" });
  const dir = NodePath.join(homeDir, "superwhisper", "recordings");
  yield* Effect.promise(() => NodeFSP.mkdir(dir, { recursive: true }));

  let time = 0;
  let clockError = 0;
  let asleepMs = 0;
  const wall = () => START + time + asleepMs + clockError;
  const births = new Map<string, number>();
  const folders = new Map<string, SimulatedFolder>();
  const events: Array<{ readonly at: number; readonly run: () => Promise<void> | void }> = [];
  const at = (when: number, run: () => Promise<void> | void) => {
    events.push({ at: when, run });
    events.sort((left, right) => left.at - right.at);
  };

  const readStats = MetaParser.readPathStats;
  const spy = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
    const result = await readStats(path);
    const birth = births.get(path);
    if (birth !== undefined && result.kind === "ready") {
      result.stats.birthtimeMs = birth;
      result.stats.mtimeMs = folders.get(NodePath.basename(path))?.mtimeMs ?? birth;
    }
    return result;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

  const sent: Array<readonly [string, string]> = [];
  const failed: string[] = [];
  /** Threads that were told that only the first transcript was sent. */
  const warned: string[] = [];
  const service = yield* makeDesktopSuperwhisperService({
    platform: "darwin",
    homeDir,
    nowMonotonicMs: () => time + asleepMs,
    nowWallIso: () => DateTime.formatIso(DateTime.makeUnsafe(wall())),
    pollIntervalMs: 0,
    autoRetranscribe: Effect.succeed("ready"),
    watcherFactory: () => ({ close: () => undefined }),
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        DesktopAppSettings.layerTest(),
        Layer.mock(DesktopWindow.DesktopWindow, {
          dispatchSuperwhisperEvent: (event) =>
            Effect.sync(() => {
              const { target } = event.type === "delivery-ready" ? event.delivery : event.arm;
              if (target.kind !== "thread") return;
              if (event.type === "delivery-ready")
                sent.push([target.threadId, event.delivery.text]);
              else if (event.type === "arm-ended" && event.arm.state !== "delivered") {
                (event.arm.deliveryId === null ? failed : warned).push(target.threadId);
              }
            }),
        }),
      ),
    ),
  );

  const put = async (id: string, file: string, data: string | Buffer) => {
    const temporary = NodePath.join(homeDir, `${id}-${file}`);
    await NodeFSP.writeFile(temporary, data);
    await NodeFSP.utimes(temporary, wall() / 1_000, wall() / 1_000);
    await NodeFSP.rename(temporary, NodePath.join(dir, id, file));
  };
  const create = async (id: string) => {
    births.set(NodePath.join(dir, id), wall());
    folders.set(id, { id, mtimeMs: wall(), wavMtimeMs: null, finished: false });
    await NodeFSP.mkdir(NodePath.join(dir, id));
  };
  const writeAudio = async (id: string, seconds: number, open = false) => {
    const folder = folders.get(id)!;
    await put(id, "output.wav", wav(seconds, open));
    if (folder.wavMtimeMs === null) {
      await put(id, "meta.json", JSON.stringify(EARLY_META));
      folder.mtimeMs = wall();
    }
    folder.wavMtimeMs = wall();
  };
  /** Writes the transcript, then its formatted text. Jarvis and the owner need the last of them. */
  const finishAt = (
    when: number,
    {
      id,
      text,
      seconds,
      formatted,
    }: { id: string; text: string; seconds: number; formatted?: boolean | undefined },
    onDone?: () => void,
  ) => {
    const said = { rawResult: text, result: text, duration: seconds * 1_000, processingTime: 900 };
    const write = (more: Record<string, unknown>) =>
      put(id, "meta.json", JSON.stringify({ ...EARLY_META, ...said, ...more }));
    const mode = formatted
      ? { modeName: "Custom", languageModelName: "Model" }
      : { modeName: "Voice" };
    if (formatted) at(when, () => write(mode));
    at(formatted ? when + FORMAT_MS : when, async () => {
      await write(formatted ? { ...mode, llmResult: text } : mode);
      Object.assign(folders.get(id)!, { finished: true, mtimeMs: wall() });
      onDone?.();
    });
  };

  // Jarvis imports one finished long recording at a time, while `superwhisper_activity.py` is idle.
  const toImport: Dictation[] = [];
  let importing: string | null = null;
  const busy = ({ wavMtimeMs, mtimeMs, finished }: SimulatedFolder) =>
    wavMtimeMs === null ? wall() - mtimeMs < 240_000 : !finished && wall() - wavMtimeMs < 120_000;
  const startImport = async (source: Dictation) => {
    const { seconds } = source;
    const id = `import-of-${source.id}`;
    await create(id);
    importing = id;
    const writtenMs = time + (source.importEmptyMs ?? 700);
    at(writtenMs, () => writeAudio(id, seconds));
    finishAt(writtenMs + (source.transcribeMs ?? 2_000), {
      id,
      text: `${source.id}, in full`,
      seconds,
    });
  };
  let idleSinceMs = 0;
  const runJarvis = async () => {
    if (importing && folders.get(importing)!.finished) importing = null;
    if (importing || [...folders.values()].some(busy)) idleSinceMs = time;
    const [source] = toImport;
    if (!source || time < jarvisStartsMs) return;
    if (time - idleSinceMs < (source.importDelayMs ?? 10_000)) return;
    toImport.shift();
    await startImport(source);
  };

  return {
    sent,
    failed,
    warned,
    at,
    now: () => time,
    adjustClock: (ms: number) => {
      clockError += ms;
    },
    sleep: (ms: number) => {
      asleepMs += ms;
    },
    arm: (threadId: string) =>
      service.arm({
        target: { kind: "thread", environmentId: EnvironmentId.make("session"), threadId },
      }),
    cancel: (armId: string) => service.cancel({ armId }),
    detects: Effect.map(service.detectRecording, ({ available }) => available),
    dictate: (dictation: Dictation) => {
      const { id, startMs, seconds, cancelled, pause } = dictation;
      const spokenAt = (second: number) =>
        startMs + second * 1_000 + (pause && second > pause.atSeconds ? pause.ms : 0);
      const end = spokenAt(seconds) + 300;
      if (dictation.stray) at(startMs - 1_000, () => create(`stray-before-${id}`));
      at(startMs, () => create(id));
      for (let second = dictation.firstFileSeconds ?? 16; second < seconds; second += 15) {
        at(spokenAt(second), () => writeAudio(id, second, dictation.openHeader));
      }
      if (cancelled === "deleted") {
        at(end, () => {
          folders.delete(id);
          return NodeFSP.rm(NodePath.join(dir, id), { recursive: true });
        });
      }
      if (cancelled === "failed") {
        at(startMs + 1_700, async () => {
          await writeAudio(id, 0);
          const meta = { ...EARLY_META, recordingDevice: "Synthetic microphone" };
          await put(id, "meta.json", JSON.stringify(meta));
        });
      }
      if (cancelled) return;
      const { importAtMs } = dictation;
      if (importAtMs !== undefined) at(importAtMs, () => startImport(dictation));
      at(end, () => writeAudio(id, seconds));
      finishAt(end + (dictation.transcribeMs ?? 2_000), { ...dictation, text: id }, () => {
        if (seconds > 270 && importAtMs === undefined) toImport.push(dictation);
      });
    },
    /** Runs until `end`, scanning at least every two seconds and after everything that happens. */
    runUntil: Effect.fnUntraced(function* (end: number) {
      while (time < end) {
        time = Math.min(end, time + STEP_MS, Math.max(time, events[0]?.at ?? end));
        while (events[0] && events[0].at <= time) {
          const event = events.shift()!;
          yield* Effect.promise(async () => event.run());
        }
        yield* Effect.promise(runJarvis);
        yield* service.scanNow;
        for (const { armId, deliveryId } of yield* service.listPendingDeliveries) {
          yield* service.acknowledgeDelivery({ armId, deliveryId });
        }
      }
    }),
  };
});

/**
 * One owner's session. Thread A is armed for one recording and thread B for a later one. There can be
 * dictations for other apps before, between and after them. A's recording can be cancelled, and its
 * import can start just after the second recording did.
 */
const playSession = Effect.fnUntraced(function* (seed: number) {
  const { chance, between } = seeded(seed);
  const session = yield* makeSession();
  const disturbance = (["none", "clock", "sleep", "left", "deleted"] as const)[seed % 5]!;
  const cancelled = disturbance === "left" || disturbance === "deleted" ? disturbance : undefined;
  // Armed after it stopped, a recording shorter than this looks imported if the clock went back 3 s.
  const shortest = disturbance === "clock" ? 13 : 3;
  const openHeader = chance(0.3);
  const all: Dictation[] = [];
  let next = 5_000;
  const dictate = (id: string, options: Partial<Dictation> = {}) => {
    const long = between(271, chance(0.2) ? 1_000 : 560);
    const dictation: Dictation = {
      id,
      startMs: next,
      seconds: chance(0.5) ? between(shortest, 200) : long,
      firstFileSeconds: between(8, 21),
      importDelayMs: between(2, 51) * 1_000,
      importEmptyMs: between(200, 3_000),
      transcribeMs: between(1_000, 57_000),
      stray: chance(0.4),
      formatted: chance(0.4),
      openHeader,
      ...options,
    };
    next = endOf(dictation) + between(2, 90) * 1_000;
    if (dictation.importAtMs !== undefined) {
      const after = Math.max(next, doneAt(dictation) + FORMAT_MS);
      Object.assign(dictation, { importAtMs: after + between(1, 30) * 1_000 });
    }
    session.dictate(dictation);
    all.push(dictation);
    return dictation;
  };
  const elsewhere = (id: string) => (chance(0.3) ? dictate(id) : null);
  const before = elsewhere("before");
  // Cancelled and restarted within 5 s, a recording still counts as the same one.
  const isRace = !cancelled && disturbance !== "sleep" && chance(0.3);
  const one = dictate("one", {
    ...(cancelled && { cancelled, seconds: between(6, 60) }),
    ...(isRace && { importAtMs: 0, seconds: between(271, 560) }),
  });
  const latestForA =
    !cancelled && chance(0.3) ? Math.min(doneAt(one) - 500, next - 1_500) : endOf(one) - 500;
  const unrelated = isRace ? null : elsewhere("between");
  const two = dictate("two", {
    ...(chance(0.3) && { seconds: one.seconds + between(0, 3) * 7 }),
    ...(isRace && { seconds: between(100, 400) }),
  });
  const lastEnd = endOf(elsewhere("after") ?? two);
  const disturbedAt = between(one.startMs, endOf(two));
  if (disturbance === "clock") {
    session.at(disturbedAt, () => session.adjustClock(between(-3, 4) * 1_000));
  } else if (disturbance === "sleep") {
    session.at(disturbedAt, () => session.sleep(between(5, 50) * 60_000));
  }

  const arm = Effect.fnUntraced(function* (
    threadId: string,
    from: number,
    to: number,
    own: Dictation,
  ) {
    yield* session.runUntil(between(from, Math.max(from + 1, to)));
    // After a sleep, a recording only counts again once Superwhisper has written to it.
    if (session.now() > own.startMs && disturbance !== "sleep")
      assert.isTrue(yield* session.detects);
    yield* session.arm(threadId);
  });
  // With an earlier dictation still unfinished, only a recording that has begun is certainly meant.
  yield* arm("a", before || chance(0.5) ? one.startMs + 500 : 1_000, latestForA, one);
  const fromB = unrelated || (before && cancelled) ? two.startMs + 500 : session.now() + 500;
  if (isRace) yield* arm("b", one.importAtMs!, one.importAtMs! + one.importEmptyMs!, two);
  else yield* arm("b", fromB, endOf(two) - 500, two);
  while (session.sent.length + session.failed.length < 2 && session.now() < lastEnd + 1_500_000) {
    yield* session.runUntil(session.now() + 20_000);
  }
  yield* session.runUntil(Math.max(session.now(), lastEnd) + 200_000);

  // Two long recordings of the same size may fall back to their own first transcripts, and so may one
  // that later recordings keep Jarvis from importing for longer than the service waits. The owner
  // must be told.
  const right = (threadId: string, own: Dictation) => {
    const got = session.sent.filter(([to]) => to === threadId).map(([, words]) => words);
    if (own.cancelled) return got.length === 0 && session.failed.includes(threadId);
    const isLong = own.seconds > 270;
    const alike = all.some((other) => other !== own && other.seconds === own.seconds);
    const mayBeFirst = !isLong || alike || lastEnd - doneAt(own) > 900_000;
    const isFirst = got[0] === own.id && mayBeFirst;
    const isFull = isLong && got[0] === `${own.id}, in full`;
    const isWarned = session.warned.includes(threadId);
    return got.length === 1 && (isFull || isFirst) && isWarned === (isLong && isFirst);
  };
  if (right("a", one) && right("b", two)) return [];
  return [
    { seed, disturbance, all, sent: session.sent, failed: session.failed, warned: session.warned },
  ];
});

const simulated = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(NodeServices.layer), Effect.scoped);

type Session = Effect.Success<ReturnType<typeof makeSession>>;
const inSession = <A, E>(
  play: (session: Session) => Generator<Effect.Effect<unknown, E>, A>,
  jarvisStartsMs?: number,
) =>
  Effect.flatMap(makeSession(jarvisStartsMs), (session) => Effect.gen(() => play(session))).pipe(
    simulated,
  );

describe("a simulated Superwhisper session", () => {
  it.effect.each(Array.from({ length: 25 }, (_, seed) => seed))(
    "sends every recording once, to its own thread (seed %s)",
    (seed) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* playSession(seed), []);
      }).pipe(simulated),
  );

  it.effect.each([
    { cancelled: "left", seconds: 10 },
    { cancelled: "left", seconds: 40 },
    { cancelled: "deleted", seconds: 10 },
    { cancelled: "deleted", seconds: 40 },
  ] as const)(
    "gives nothing to a thread whose recording was cancelled after $seconds s ($cancelled)",
    ({ cancelled, seconds }) =>
      inSession(function* (session) {
        session.dictate({ id: "one", startMs: 2_000, seconds, cancelled });
        yield* session.runUntil(4_000);
        yield* session.arm("a");
        const startMs = (seconds + 10) * 1_000;
        session.dictate({ id: "elsewhere", startMs, seconds: 20, stray: true });
        session.dictate({ id: "two", startMs: startMs + 40_000, seconds: 20, stray: true });
        yield* session.runUntil(startMs + 42_000);
        yield* session.arm("b");
        yield* session.runUntil(300_000);
        assert.deepEqual(session.sent, [["b", "two"]]);
        assert.deepEqual(session.failed, ["a"]);
      }),
  );

  it.effect.each([
    { before: "is transcribed", armedAfterMs: 2_000, cancelled: undefined },
    { before: "is transcribed", armedAfterMs: 22_000, cancelled: undefined },
    { before: "never gets a transcript", armedAfterMs: 2_000, cancelled: "left" },
    { before: "never gets a transcript", armedAfterMs: 22_000, cancelled: "left" },
  ] as const)(
    "takes the recording that runs $armedAfterMs ms in while the one before it $before",
    ({ armedAfterMs, cancelled }) =>
      inSession(function* (session) {
        session.dictate({ id: "before", startMs: 0, seconds: 40, transcribeMs: 57_000, cancelled });
        session.dictate({ id: "mine", startMs: 43_000, seconds: 30, stray: true });
        session.dictate({ id: "next", startMs: 90_000, seconds: 20, stray: true });
        yield* session.runUntil(43_000 + armedAfterMs);
        yield* session.arm("a");
        yield* session.arm("b");
        yield* session.runUntil(300_000);
        assert.deepEqual(session.sent, [
          ["a", "mine"],
          ["b", "next"],
        ]);
      }),
  );

  it.effect.each([
    { pauseMs: 0, sleepMs: 3_600_000, sent: [["a", "mine, in full"]] as const, failed: [] },
    { pauseMs: 90_000, sleepMs: 0, sent: [["a", "mine, in full"]] as const, failed: [] },
    { pauseMs: 400_000, sleepMs: 0, sent: [], failed: ["a"] },
  ])(
    "follows an 11 minute recording through a pause of $pauseMs ms and $sleepMs ms of sleep",
    ({ pauseMs, sleepMs, sent, failed }) =>
      inSession(function* (session) {
        session.dictate({ id: "earlier", startMs: 0, seconds: 300 });
        const pause = { atSeconds: 32, ms: pauseMs };
        session.dictate({ id: "mine", startMs: 310_000, seconds: 660, pause });
        session.at(400_000, () => session.sleep(sleepMs));
        yield* session.runUntil(315_000);
        yield* session.arm("a");
        yield* session.runUntil(1_800_000);
        assert.deepEqual(session.sent, [...sent]);
        assert.deepEqual(session.failed, failed);
      }, 350_000),
  );

  it.effect.each([
    { name: "still empty", importAtMs: 315_000 },
    { name: "being written", importAtMs: 340_000 },
  ])(
    "gives B the recording that is $name when A's import is still an empty folder",
    ({ importAtMs }) =>
      inSession(function* (session) {
        const one = { id: "one", startMs: 0, seconds: 300, importAtMs, importEmptyMs: 3_000 };
        session.dictate(one);
        yield* session.runUntil(1_000);
        yield* session.arm("a");
        session.dictate({ id: "two", startMs: 310_000, seconds: 60 });
        session.dictate({ id: "elsewhere", startMs: 380_000, seconds: 20 });
        yield* session.runUntil(importAtMs + 1_000);
        yield* session.arm("b");
        yield* session.runUntil(600_000);
        assert.sameDeepMembers(session.sent, [
          ["a", "one, in full"],
          ["b", "two"],
        ]);
      }),
  );

  it.effect.each([
    { name: "14 s shorter", seconds: 286, ending: ", in full", warned: [] },
    { name: "of the same size", seconds: 300, ending: "", warned: ["a", "b"] },
  ])("tells the import of a long recording from one $name", ({ seconds, ending, warned }) =>
    inSession(function* (session) {
      session.dictate({ id: "one", startMs: 2_000, seconds: 300 });
      session.dictate({ id: "two", startMs: 306_000, seconds });
      yield* session.arm("a");
      yield* session.runUntil(200_000);
      yield* session.arm("b");
      yield* session.runUntil(1_200_000);
      assert.sameDeepMembers(session.sent, [
        ["a", `one${ending}`],
        ["b", `two${ending}`],
      ]);
      assert.sameMembers(session.warned, warned);
    }),
  );

  it.effect.each([
    { importDelayMs: 85_000, sent: "one, in full", warned: [] },
    { importDelayMs: 600_000, sent: "one", warned: ["a"] },
  ])(
    "sends $sent once, with a warning only for the first, when the import starts $importDelayMs ms late",
    ({ importDelayMs, sent, warned }) =>
      inSession(function* (session) {
        session.dictate({ id: "one", startMs: 2_000, seconds: 300, importDelayMs });
        yield* session.arm("a");
        yield* session.runUntil(420_000);
        yield* session.runUntil(1_200_000);
        assert.deepEqual(session.sent, [["a", sent]]);
        assert.deepEqual(session.warned, warned);
      }),
  );

  it.effect.each([
    { name: "cancelled", seconds: 40 },
    { name: "expired in a pause", seconds: 40, pause: { atSeconds: 20, ms: 200_000 } },
  ])("takes the same recording again after its capture was $name", ({ pause, ...options }) =>
    inSession(function* (session) {
      session.dictate({ id: "one", startMs: 0, ...options, ...(pause && { pause }) });
      session.dictate({ id: "next", startMs: 300_000, seconds: 20 });
      yield* session.runUntil(18_000);
      const { armId } = yield* session.arm("a");
      yield* session.runUntil(19_000);
      if (pause) yield* session.runUntil(200_000);
      else yield* session.cancel(armId);
      assert.deepEqual(session.failed, ["a"]);
      yield* session.arm("a");
      yield* session.runUntil(500_000);
      assert.deepEqual(session.sent, [["a", "one"]]);
    }),
  );

  it.effect("passes over a recording that failed at once", () =>
    inSession(function* (session) {
      session.dictate({ id: "broken", startMs: 0, seconds: 1, cancelled: "failed" });
      session.dictate({ id: "mine", startMs: 20_000, seconds: 30 });
      yield* session.runUntil(10_000);
      assert.isFalse(yield* session.detects);
      yield* session.arm("a");
      yield* session.runUntil(200_000);
      assert.deepEqual(session.sent, [["a", "mine"]]);
    }),
  );

  it.effect("does not take the import of a recording made 2 h 5 min earlier for its own", () =>
    inSession(function* (session) {
      session.dictate({ id: "earlier", startMs: 0, seconds: 300, importAtMs: 7_800_000 });
      session.dictate({ id: "mine", startMs: 7_490_000, seconds: 300 });
      yield* session.runUntil(7_500_000);
      yield* session.arm("a");
      yield* session.runUntil(8_300_000);
      assert.deepEqual(session.sent, [["a", "mine"]]);
      assert.deepEqual(session.warned, ["a"]);
    }),
  );
});

describe("isImportedRecording", () => {
  it.each([
    { audio: 300, after: 0.5, imported: true },
    { audio: 271, after: 15, imported: true },
    { audio: 4, after: 2, imported: true },
    { audio: 5, after: 2, live: 1.75, imported: true },
    { audio: 60, after: 60.3, imported: false },
    { audio: 60, after: 200, imported: false },
    // The clock was set back.
    { audio: 60, after: 57.3, imported: false },
    { audio: 2, after: 1.3, imported: false },
    { audio: 300, after: 240.3, imported: false },
    { audio: 60, after: -540, imported: false },
    { audio: 5, after: 2, live: 4.75, imported: false },
  ])(
    "is $imported for $audio s of audio written $after s after its folder, $live s of it known live",
    ({ audio, after, live = 0, imported }) => {
      const wavStats = { size: 1, ino: 1, mtimeMs: START + after * 1_000 };
      const folder = { stats: { birthtimeMs: START }, files: { wavStats, audioMs: audio * 1_000 } };
      assert.equal(isImportedRecording(folder, live * 1_000), imported);
    },
  );
});

describe("findRetry", () => {
  const folder = (
    id: string,
    audioBytes: number,
    at: number,
    imported = false,
  ): RetryCandidate => ({
    id,
    imported,
    audioBytes,
    createdAtMs: at,
    finishedAtMs: at + 1,
  });
  const again = (bytes: number, at = 10, id = "again") => folder(id, bytes, at, true);
  const two = folder("two", 300, 5);

  it.each([
    { name: "is a copy", others: [again(300)], match: "again" },
    { name: "is a byte longer", others: [again(301)], match: null },
    { name: "is older than itself", others: [again(300, 0)], match: null },
    { name: "is as long as another one", others: [two, again(300)], match: "ambiguous" },
    { name: "comes twice", others: [again(300), again(300, 20, "b")], match: "ambiguous" },
    {
      name: "is as long as a running one",
      others: [{ ...two, finishedAtMs: null }, again(300)],
      match: "again",
    },
    {
      name: "is older than another one",
      others: [again(300), folder("two", 300, 20)],
      match: "again",
    },
  ])("matches a recording to an import that $name", ({ others, match }) => {
    const one = folder("one", 300, 0);
    const found = findRetry({ id: "one", audioBytes: 300, finishedAtMs: 1 }, [one, ...others]);
    assert.equal(typeof found === "object" ? (found?.id ?? null) : found, match);
  });
});
