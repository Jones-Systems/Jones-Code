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
import { afterAll, beforeAll, vi } from "vite-plus/test";

import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { makeDesktopSuperwhisperService } from "./DesktopSuperwhisperService.ts";
import * as MetaParser from "./metaParser.ts";
import { findRetry, isImportedRecording, type RetryCandidate } from "./retranscription.ts";
import { EARLY_META, wav } from "./superwhisperFixtures.ts";

const START = 1_800_000_000_000;
const SETTLED_FS_NOW_MS = 4_000_000_000_000;
const settledFsNow = () => SETTLED_FS_NOW_MS;
const STEP_MS = 2_000;
const FORMAT_MS = 4_500;

const birthsByPath = new Map<string, number>();
const foldersByPath = new Map<string, SimulatedFolder>();
let readPathStatsSpy: { mockRestore(): void } | undefined;

beforeAll(() => {
  const readStats = MetaParser.readPathStats;
  readPathStatsSpy = vi.spyOn(MetaParser, "readPathStats").mockImplementation(async (path) => {
    const result = await readStats(path);
    const birth = birthsByPath.get(path);
    if (birth !== undefined && result.kind === "ready") {
      result.stats.birthtimeMs = birth;
      result.stats.mtimeMs = foldersByPath.get(path)?.mtimeMs ?? birth;
    }
    return result;
  });
});

afterAll(() => {
  readPathStatsSpy?.mockRestore();
  readPathStatsSpy = undefined;
  birthsByPath.clear();
  foldersByPath.clear();
});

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
/** A folder with the dates it had elsewhere, before it was moved into the recordings folder. */
interface MovedFolder extends Pick<Dictation, "id" | "startMs" | "seconds"> {
  readonly holds?: "transcript" | "unformatted" | "audio" | "nothing";
  /** Whether it was copied, so that only its files keep their dates. */
  readonly copied?: boolean;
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
  const ownedPaths = new Set<string>();
  const folders = new Map<string, SimulatedFolder>();
  const events: Array<{ readonly at: number; readonly run: () => Promise<void> | void }> = [];
  const at = (when: number, run: () => Promise<void> | void) => {
    events.push({ at: when, run });
    events.sort((left, right) => left.at - right.at);
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const path of ownedPaths) {
        birthsByPath.delete(path);
        foldersByPath.delete(path);
      }
      ownedPaths.clear();
    }),
  );

  const sent: Array<readonly [string, string]> = [];
  const failed: string[] = [];
  const failureCodes: Array<string | undefined> = [];
  /** Threads that were told that only the first transcript was sent. */
  const warned: string[] = [];
  /** What a thread that still waits was told. */
  const told: Array<readonly [string, string]> = [];
  const service = yield* makeDesktopSuperwhisperService({
    platform: "darwin",
    homeDir,
    nowMonotonicMs: () => time + asleepMs,
    nowWallIso: () => DateTime.formatIso(DateTime.makeUnsafe(wall())),
    nowFsMs: settledFsNow,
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
              if (target.kind === "draft") return;
              const to = target.kind === "question" ? `${target.threadId}?` : target.threadId;
              if (event.type === "delivery-ready") sent.push([to, event.delivery.text]);
              else if (event.type === "arm-ended" && event.arm.state !== "delivered") {
                (event.arm.deliveryId === null ? failed : warned).push(to);
                failureCodes.push(event.arm.failureCode);
              } else if (event.type === "arm-updated" && event.arm.reason !== null) {
                told.push([to, /failed|only paused the last/.exec(event.arm.reason)![0]]);
              }
            }),
        }),
      ),
    ),
  );

  const put = async (id: string, file: string, data: string | Buffer, writtenMs = wall()) => {
    const temporary = NodePath.join(homeDir, `${id}-${file}`);
    await NodeFSP.writeFile(temporary, data);
    await NodeFSP.utimes(temporary, writtenMs / 1_000, writtenMs / 1_000);
    await NodeFSP.rename(temporary, NodePath.join(dir, id, file));
  };
  const create = async (id: string) => {
    const folderPath = NodePath.join(dir, id);
    const folder: SimulatedFolder = { id, mtimeMs: wall(), wavMtimeMs: null, finished: false };
    ownedPaths.add(folderPath);
    birthsByPath.set(folderPath, wall());
    foldersByPath.set(folderPath, folder);
    folders.set(id, folder);
    await NodeFSP.mkdir(folderPath);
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
  const finishAt = (when: number, recording: Dictation, text: string, onDone?: () => void) => {
    const { id, seconds, formatted } = recording;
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
    const copy = { ...source, id: `import-of-${source.id}`, formatted: false };
    await create(copy.id);
    importing = copy.id;
    const writtenMs = time + (source.importEmptyMs ?? 700);
    at(writtenMs, () => writeAudio(copy.id, source.seconds));
    finishAt(writtenMs + (source.transcribeMs ?? 2_000), copy, `${source.id}, in full`);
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
    failureCodes,
    warned,
    told,
    at,
    now: () => time,
    adjustClock: (ms: number) => {
      clockError += ms;
    },
    sleep: (ms: number) => {
      asleepMs += ms;
    },
    startImport,
    /** "a" is the message box of thread a, and "a?" a question in it. */
    arm: (to: string) => {
      const thread = { environmentId: EnvironmentId.make("session"), threadId: to[0]! };
      const question = { kind: "question", requestId: "r", questionId: "q", ...thread } as const;
      return service.arm({ target: to.endsWith("?") ? question : { kind: "thread", ...thread } });
    },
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
          const folderPath = NodePath.join(dir, id);
          folders.delete(id);
          birthsByPath.delete(folderPath);
          foldersByPath.delete(folderPath);
          return NodeFSP.rm(folderPath, { recursive: true });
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
      finishAt(end + (dictation.transcribeMs ?? 2_000), dictation, id, () => {
        if (seconds > 270 && importAtMs === undefined) toImport.push(dictation);
      });
    },
    /** Moves a folder in at once, as a rename on the same disk does. */
    moveIn: async ({ id, startMs, seconds, holds = "transcript", copied }: MovedFolder) => {
      const from = NodePath.join(homeDir, `elsewhere-${id}`);
      const to = NodePath.join(dir, id);
      const wavMtimeMs = START + startMs + seconds * 1_000 + 300;
      const doneMs = wavMtimeMs + 2_000;
      const place = async (file: string, data: string | Buffer, writtenMs: number) => {
        await NodeFSP.writeFile(NodePath.join(from, file), data);
        await NodeFSP.utimes(NodePath.join(from, file), writtenMs / 1_000, writtenMs / 1_000);
      };
      await NodeFSP.mkdir(from);
      if (holds !== "nothing") await place("output.wav", wav(seconds), wavMtimeMs);
      if (holds === "audio") await place("meta.json", JSON.stringify(EARLY_META), wavMtimeMs);
      if (holds === "transcript" || holds === "unformatted") {
        const said = { rawResult: id, result: id, duration: seconds * 1_000, processingTime: 900 };
        const mode =
          holds === "transcript"
            ? { modeName: "Voice" }
            : { modeName: "Custom", languageModelName: "Model" };
        await place("meta.json", JSON.stringify({ ...EARLY_META, ...said, ...mode }), doneMs);
      }
      const finished = holds === "transcript";
      const folder: SimulatedFolder = {
        id,
        mtimeMs: START + startMs,
        wavMtimeMs: holds === "nothing" ? null : wavMtimeMs,
        finished,
      };
      ownedPaths.add(to);
      birthsByPath.set(to, copied ? wall() : START + startMs);
      foldersByPath.set(to, folder);
      folders.set(id, folder);
      await NodeFSP.rename(from, to);
    },
    /** Only the first `seconds` of the audio have been copied so far. */
    copyAudio: (id: string, seconds: number) => put(id, "output.wav", wav(seconds)),
    finishCopy: async ({ id, startMs, seconds }: MovedFolder) => {
      const doneMs = START + startMs + seconds * 1_000 + 2_300;
      const said = { rawResult: id, duration: seconds * 1_000, modeName: "Voice" };
      await put(id, "output.wav", wav(seconds), doneMs - 2_000);
      await put(id, "meta.json", JSON.stringify({ ...EARLY_META, ...said }), doneMs);
      Object.assign(folders.get(id)!, { finished: true, wavMtimeMs: doneMs - 2_000 });
    },
    /** Superwhisper goes on with a recording that is already there. */
    resume: (id: string, startMs: number, seconds: number) => {
      const recording = { id, startMs, seconds };
      at(startMs, () => writeAudio(id, seconds));
      finishAt(startMs + 2_000, recording, id);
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

  const arm = Effect.fnUntraced(function* (id: string, from: number, to: number, own: Dictation) {
    yield* session.runUntil(between(from, Math.max(from + 1, to)));
    // After a sleep, a recording only counts again once Superwhisper has written to it.
    if (session.now() > own.startMs && disturbance !== "sleep")
      assert.isTrue(yield* session.detects);
    yield* session.arm(id);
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
  const { sent, failed, warned } = session;
  return right("a", one) && right("b", two) ? [] : [{ disturbance, all, sent, failed, warned }];
});

const simulated = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(NodeServices.layer), Effect.scoped);

interface Outcome {
  readonly sent: ReadonlyArray<readonly [threadId: string, words: string]>;
  readonly failed?: ReadonlyArray<string>;
  readonly warned?: ReadonlyArray<string>;
  readonly told?: ReadonlyArray<readonly [threadId: string, what: string]>;
}
/** Arms or cancels each thread at its time, and checks what every thread got and was told in the end. */
const play = (
  dictations: ReadonlyArray<Dictation>,
  arms: ReadonlyArray<readonly [atMs: number, threadId: string, action?: "cancel"]>,
  { sent, failed = [], warned = [], told = [] }: Outcome,
  { sleepMs = 0, jarvisStartsMs = 0, endMs = 1_400_000 } = {},
) =>
  Effect.gen(function* () {
    const session = yield* makeSession(jarvisStartsMs);
    for (const dictation of dictations) session.dictate(dictation);
    session.at(400_000, () => session.sleep(sleepMs));
    const armIds = new Map<string, string>();
    for (const [atMs, threadId, action] of arms) {
      yield* session.runUntil(atMs);
      if (action === "cancel") {
        yield* session.cancel(armIds.get(threadId)!);
        continue;
      }
      if (dictations[0]?.cancelled === "failed") assert.isFalse(yield* session.detects);
      armIds.set(threadId, (yield* session.arm(threadId)).armId);
    }
    yield* session.runUntil(endMs);
    assert.deepEqual(session.sent, [...sent]);
    assert.deepEqual(session.failed, [...failed]);
    assert.deepEqual(session.warned, [...warned]);
    assert.deepEqual(session.told, [...told]);
  }).pipe(simulated);

const elsewhere = [["b", "only paused the last"]] as const;

describe("a simulated Superwhisper session", { concurrent: true }, () => {
  it.effect.each(Array.from({ length: 25 }, (_, seed) => seed))(
    "sends every recording once, to its own thread (seed %s)",
    (seed) => Effect.map(playSession(seed), (wrong) => assert.deepEqual(wrong, [])).pipe(simulated),
  );

  it.effect("sends nobody another thread's words after a sleep during Jarvis's import", () =>
    Effect.gen(function* () {
      const [session] = yield* playSession(1077);
      // The import can no longer be proven to be A's, so A gets its first transcript and is told.
      assert.deepEqual(
        new Map(session?.sent),
        new Map([
          ["a", "one"],
          ["b", "two"],
        ]),
      );
      assert.deepEqual(session?.failed, []);
      assert.deepEqual(session?.warned, ["a"]);
    }).pipe(simulated),
  );

  it.effect.each([
    { name: "holds an import of an unknown recording", known: false },
    { name: "passes over the import of a known one", known: true },
  ])("$name that the computer slept through", ({ known }) =>
    Effect.gen(function* () {
      const session = yield* makeSession();
      const source = { id: "source", startMs: 1_000, seconds: 300, importEmptyMs: 3_000 };
      if (known) session.dictate({ ...source, importAtMs: 340_000 });
      else session.at(340_000, () => session.startImport(source));
      session.at(341_000, () => session.sleep(480_000));
      session.dictate({ id: "mine", startMs: 380_000, seconds: 30 });
      yield* session.runUntil(330_000);
      yield* session.arm("b");
      yield* session.runUntil(700_000);
      assert.deepEqual(session.sent, known ? [["b", "mine"]] : []);
      assert.deepEqual(session.failed, known ? [] : ["b"]);
      assert.deepEqual(session.failureCodes, known ? [] : ["recording_unclear_after_sleep"]);
    }).pipe(simulated),
  );

  it.effect("still sends a recording that the computer slept through", () =>
    Effect.gen(function* () {
      const session = yield* makeSession();
      session.dictate({ id: "mine", startMs: 5_000, seconds: 60 });
      session.at(8_000, () => session.sleep(480_000));
      yield* session.runUntil(6_000);
      yield* session.arm("a");
      yield* session.runUntil(200_000);
      assert.deepEqual(session.sent, [["a", "mine"]]);
    }).pipe(simulated),
  );

  it.effect.each([
    { cancelled: "left", seconds: 10 },
    { cancelled: "left", seconds: 40 },
    { cancelled: "deleted", seconds: 10 },
    { cancelled: "deleted", seconds: 40 },
  ] as const)(
    "gives nothing to a thread whose recording was cancelled after $seconds s ($cancelled)",
    ({ cancelled, seconds }) => {
      const startMs = (seconds + 10) * 1_000;
      const one = { id: "one", startMs: 2_000, seconds, cancelled };
      const elsewhere = { id: "elsewhere", startMs, seconds: 20, stray: true };
      const two = { ...elsewhere, id: "two", startMs: startMs + 40_000 };
      const arms = [[4_000, "a"] as const, [startMs + 42_000, "b"] as const];
      return play([one, elsewhere, two], arms, { sent: [["b", "two"]], failed: ["a"] });
    },
  );

  it.effect.each([
    { before: "is transcribed", armedAfterMs: 2_000, cancelled: undefined },
    { before: "is transcribed", armedAfterMs: 22_000, cancelled: undefined },
    { before: "never gets a transcript", armedAfterMs: 2_000, cancelled: "left" },
    { before: "never gets a transcript", armedAfterMs: 22_000, cancelled: "left" },
  ] as const)(
    "takes the recording that runs $armedAfterMs ms in while the one before it $before",
    ({ armedAfterMs, cancelled }) => {
      const before = { id: "before", startMs: 0, seconds: 40, transcribeMs: 57_000, cancelled };
      const mine = { id: "mine", startMs: 43_000, seconds: 30, stray: true };
      const next = { id: "next", startMs: 90_000, seconds: 20, stray: true };
      const arms = ["a", "b"].map((threadId) => [43_000 + armedAfterMs, threadId] as const);
      const sent = [["a", "mine"] as const, ["b", "next"] as const];
      return play([before, mine, next], arms, { sent });
    },
  );

  it.effect.each([
    { pauseMs: 0, sleepMs: 3_600_000, outcome: { sent: [["a", "mine, in full"]] } },
    { pauseMs: 90_000, sleepMs: 0, outcome: { sent: [["a", "mine, in full"]] } },
    { pauseMs: 400_000, sleepMs: 0, outcome: { sent: [], failed: ["a"] } },
  ] as const)(
    "follows an 11 minute recording through a pause of $pauseMs ms and $sleepMs ms of sleep",
    ({ pauseMs, sleepMs, outcome }) => {
      const earlier = { id: "earlier", startMs: 0, seconds: 300 };
      const pause = { atSeconds: 32, ms: pauseMs };
      const mine = { id: "mine", startMs: 310_000, seconds: 660, pause };
      const options = { sleepMs, jarvisStartsMs: 350_000, endMs: 1_800_000 };
      return play([earlier, mine], [[315_000, "a"]], outcome, options);
    },
  );

  it.effect.each([
    { name: "still empty", importAtMs: 315_000, armedAtMs: 316_000 },
    { name: "still empty and already held", importAtMs: 317_000, armedAtMs: 311_000 },
    { name: "being written", importAtMs: 340_000, armedAtMs: 341_000 },
    { name: "being transcribed", importAtMs: 371_000, armedAtMs: 372_000 },
  ])(
    "gives B the recording that is $name when A's import is still an empty folder",
    ({ importAtMs, armedAtMs }) => {
      const one = { id: "one", startMs: 0, seconds: 300, importAtMs, importEmptyMs: 3_000 };
      const two = { id: "two", startMs: 310_000, seconds: 60, transcribeMs: 8_000 };
      const elsewhere = { id: "elsewhere", startMs: 380_000, seconds: 20 };
      const arms = [[1_000, "a"] as const, [armedAtMs, "b"] as const];
      const sent = [["a", "one, in full"] as const, ["b", "two"] as const];
      return play([one, two, elsewhere], arms, { sent });
    },
  );

  it.effect.each([
    { name: "14 s shorter", seconds: 286, ending: ", in full", warned: [] },
    { name: "of the same size", seconds: 300, ending: "", warned: ["a", "b"] },
  ])("tells the import of a long recording from one $name", ({ seconds, ending, warned }) => {
    const one = { id: "one", startMs: 2_000, seconds: 300 };
    const arms = [[0, "a"] as const, [200_000, "b"] as const];
    const sent = [["a", `one${ending}`] as const, ["b", `two${ending}`] as const];
    return play([one, { id: "two", startMs: 306_000, seconds }], arms, { sent, warned });
  });

  it.effect.each([
    { importDelayMs: 85_000, sent: "one, in full", warned: [] },
    { importDelayMs: 600_000, sent: "one", warned: ["a"] },
  ])(
    "sends $sent once, with a warning only for the first, when the import starts $importDelayMs ms late",
    ({ importDelayMs, sent, warned }) => {
      const one = { id: "one", startMs: 2_000, seconds: 300, importDelayMs };
      return play([one], [[0, "a"]], { sent: [["a", sent]], warned });
    },
  );

  it.effect.each([
    { name: "was cancelled", after: [[19_000, "a", "cancel"] as const], by: "a", sent: "one" },
    { name: "was cancelled", after: [[19_000, "a", "cancel"] as const], by: "b", sent: "one" },
    { name: "expired in a pause", pauseMs: 200_000, by: "a", sent: "one" },
    { name: "expired in a pause", pauseMs: 200_000, by: "a?", sent: "one" },
    { name: "expired in a pause", pauseMs: 200_000, by: "b", sent: "next", told: elsewhere },
  ])(
    "gives $by $sent when it is armed after a's capture $name",
    ({ after = [], pauseMs = 0, by, sent, told = [] }) => {
      const pause = { atSeconds: 20, ms: pauseMs };
      const one = { id: "one", startMs: 0, seconds: 40, pause };
      const next = { id: "next", startMs: 300_000, seconds: 20 };
      const arms = [[18_000, "a"] as const, ...after, [pauseMs + 21_000, by] as const];
      return play([one, next], arms, { sent: [[by, sent]], failed: ["a"], told });
    },
  );

  it.effect(
    "tells a waiting thread whose the paused recording is, and how to move it works",
    () => {
      const one = { id: "one", startMs: 0, seconds: 40, pause: { atSeconds: 20, ms: 200_000 } };
      const next = { id: "next", startMs: 300_000, seconds: 20 };
      const arms = [
        [18_000, "a"],
        [19_000, "b"],
        [19_500, "a?"],
        [222_000, "a"],
        [223_000, "a", "cancel"],
        [224_000, "b", "cancel"],
        [225_000, "b"],
      ] as const;
      const sent = [["b", "one"] as const, ["a?", "next"] as const];
      return play([one, next], arms, { sent, failed: ["a", "a", "b"], told: elsewhere });
    },
  );

  it.effect("gives nobody the paused recording that a cancelled thread was waiting for", () => {
    const pause = { atSeconds: 20, ms: 300_000 };
    const one = { id: "one", startMs: 0, seconds: 40, pause, formatted: true };
    const next = { id: "next", startMs: 380_000, seconds: 20 };
    // B comes once the words of the first one are known, but not yet formatted.
    const arms = [
      [170_000, "a"],
      [180_000, "a", "cancel"],
      [344_000, "b"],
    ] as const;
    return play([one, next], arms, { sent: [["b", "next"]], failed: ["a"] });
  });

  it.effect.each([
    { seconds: 20, sent: "one" },
    { seconds: 300, sent: "one, in full" },
  ])("sends $sent when a is armed just after a recording of $seconds s finished", (played) => {
    const one = { id: "one", startMs: 0, seconds: played.seconds };
    const two = { id: "two", startMs: 400_000, seconds: 20 };
    return play([one, two], [[doneAt(one) + 750, "a"]], { sent: [["a", played.sent]] });
  });

  it.effect("leaves b the next recording when a is cancelled just after it began", () => {
    const one = { id: "one", startMs: 10_000, seconds: 10, cancelled: "left" } as const;
    const two = { id: "two", startMs: 30_000, seconds: 40 };
    const arms = [
      [12_000, "a"],
      [13_000, "b"],
      [31_000, "a", "cancel"],
    ] as const;
    return play([one, two], arms, { sent: [["b", "two"]], failed: ["a"] });
  });

  it.effect("takes the recording that just began, not the late transcript of an older one", () => {
    const one = { id: "one", startMs: 0, seconds: 40, transcribeMs: 150_000 };
    const two = { id: "two", startMs: 180_000, seconds: 20 };
    return play([one, two], [[165_000, "a"]], { sent: [["a", "two"]] });
  });

  it.effect("keeps the recording it was armed in when the next one starts at once", () => {
    const one = { id: "one", startMs: 0, seconds: 40 };
    const empty = { id: "empty", startMs: 30_000, seconds: 1, cancelled: "left" } as const;
    const next = { id: "next", startMs: 43_000, seconds: 40 };
    return play([one, empty, next], [[32_000, "a"]], { sent: [["a", "one"]] });
  });

  it.effect.each([
    { name: "both are armed first", arms: [[1_000, "a"] as const, [2_000, "b"] as const] },
    { name: "a holds that folder", arms: [[9_500, "a"] as const, [12_000, "b"] as const] },
    {
      name: "a is cancelled and armed again",
      arms: [
        [9_500, "a"] as const,
        [12_000, "b"] as const,
        [14_000, "a", "cancel"] as const,
        [16_000, "a"] as const,
      ],
      failed: ["a"],
    },
  ])("gives a and b their recordings after an empty folder when $name", ({ arms, failed }) => {
    const one = { id: "one", startMs: 10_000, seconds: 180, stray: true };
    const two = { id: "two", startMs: 200_000, seconds: 20 };
    const sent = [["a", "one"] as const, ["b", "two"] as const];
    return play([one, two], arms, { sent, ...(failed && { failed }) });
  });

  it.effect.each([
    { name: "goes to the thread armed in it", at: 5, ms: 60_000, a: 40_000 },
    { name: "goes to nobody after a timeout", at: 30, ms: 300_000, a: 170_000, b: 200_000 },
    { name: "without files goes to nobody either", at: 5, ms: 300_000, a: 170_000, b: 295_000 },
  ])("a paused recording $name", ({ at, ms, a, b }) => {
    const one = { id: "one", startMs: 0, seconds: 40, pause: { atSeconds: at, ms } };
    const two = { id: "two", startMs: 380_000, seconds: 20 };
    if (b === undefined) return play([one, two], [[a, "a"]], { sent: [["a", "one"]] });
    const arms = [[a, "a"] as const, [b, "b"] as const];
    return play([one, two], arms, { sent: [["b", "two"]], failed: ["a"], told: elsewhere });
  });

  it.effect.each([
    { name: "tells a thread that its folder stayed empty soon after the next one", at: 1_000 },
    { name: "passes over a folder that was empty for 22 s when the next one", at: 22_000 },
  ])("$name appears", ({ at }) => {
    const left = { id: "left", startMs: 0, seconds: 1, cancelled: "left" } as const;
    const next = { id: "next", startMs: 26_000, seconds: 40 };
    if (at > 20_000) return play([left, next], [[at, "a"]], { sent: [["a", "next"]] });
    return play([left, next], [[at, "a"]], { sent: [], failed: ["a"] }, { endMs: 31_000 });
  });

  it.effect.each([0, 12_000])("passes over a recording that failed at once at %s ms", (startMs) =>
    play(
      [
        { id: "broken", startMs, seconds: 1, cancelled: "failed" },
        { id: "mine", startMs: 20_000, seconds: 30 },
      ],
      [[10_000, "a"]],
      { sent: [["a", "mine"]], told: startMs > 0 ? [["a", "failed"]] : [] },
    ),
  );

  it.effect.each([
    { afterMs: 28_000, gets: "a" },
    { afterMs: 32_000, gets: "b" },
  ])("gives $gets a recording that begins $afterMs ms after a's failed", ({ afterMs, gets }) => {
    const broken = { id: "broken", startMs: 12_000, seconds: 1, cancelled: "failed" } as const;
    const mine = { id: "mine", startMs: 14_000 + afterMs, seconds: 40, firstFileSeconds: 17 };
    const failed = gets === "a" ? ["b"] : ["a"];
    const outcome = { sent: [[gets, "mine"] as const], failed, told: [["a", "failed"]] as const };
    return play(
      [broken, mine],
      [
        [10_000, "a"],
        [11_000, "b"],
      ] as const,
      outcome,
    );
  });

  it.effect("does not take the import of a recording made 2 h 5 min earlier for its own", () => {
    const earlier = { id: "earlier", startMs: 0, seconds: 300, importAtMs: 7_800_000 };
    const mine = { id: "mine", startMs: 7_490_000, seconds: 300 };
    const outcome = { sent: [["a", "mine"] as const], warned: ["a"] };
    return play([earlier, mine], [[7_500_000, "a"]], outcome, { endMs: 8_300_000 });
  });
});

describe("a folder moved in while a thread waits", { concurrent: true }, () => {
  const HOURS_AGO = -3 * 3_600_000;
  const fresh = { id: "fresh", startMs: 40_000, seconds: 30 };
  type Session = Effect.Success<ReturnType<typeof makeSession>>;
  /** Arms thread A after 10 s, and checks what it got in the end. */
  const waits = (prepare: (session: Session) => void, sent: Outcome["sent"] = [["a", "fresh"]]) =>
    Effect.gen(function* () {
      const session = yield* makeSession();
      prepare(session);
      yield* session.runUntil(10_000);
      yield* session.arm("a");
      yield* session.runUntil(400_000);
      assert.deepEqual(session.sent, [...sent]);
      assert.deepEqual(session.failed, sent.length === 0 ? ["a"] : []);
    }).pipe(simulated);

  it.effect.each([
    { name: "a transcript from hours ago", startMs: HOURS_AGO },
    { name: "a transcript finished 20 s before", startMs: -22_300 },
    { name: "a copy of a transcript from hours ago", startMs: HOURS_AGO, copied: true },
    { name: "a transcript that was never formatted", startMs: HOURS_AGO, holds: "unformatted" },
    { name: "audio that was never transcribed", startMs: HOURS_AGO, holds: "audio" },
    { name: "a recording cancelled before its first files", startMs: HOURS_AGO, holds: "nothing" },
  ] as const)("passes over $name and sends what is said next", ({ name: _name, ...moved }) =>
    waits((session) => {
      session.at(20_000, () => session.moveIn({ id: "old", seconds: 10, ...moved }));
      session.dictate(fresh);
    }),
  );

  it.effect("sends nothing when nothing is said after a whole history was moved in", () =>
    waits((session) => {
      for (const index of [0, 1, 2]) {
        const startMs = HOURS_AGO + index * 60_000;
        session.at(20_000, () => session.moveIn({ id: `old-${index}`, startMs, seconds: 10 }));
      }
    }, []),
  );

  it.effect("sends the running recording, not the history moved in beside it", () =>
    waits((session) => {
      session.dictate({ ...fresh, startMs: 5_000 });
      session.at(12_000, () => session.moveIn({ id: "old", startMs: HOURS_AGO, seconds: 10 }));
    }),
  );

  it.effect("passes over a transcript that is still being copied when it is first seen", () =>
    waits((session) => {
      const old = { id: "old", startMs: HOURS_AGO, seconds: 10 };
      session.at(20_000, () => session.moveIn({ ...old, holds: "nothing", copied: true }));
      // Until a file is complete, it has the time of the copy.
      session.at(21_000, () => session.copyAudio("old", 1));
      session.at(22_000, () => session.finishCopy(old));
      session.dictate(fresh);
    }),
  );

  it.effect("sends a paused recording that goes on after it was moved in", () =>
    waits(
      (session) => {
        const old = { id: "old", startMs: -60_000, seconds: 20, holds: "audio" } as const;
        session.at(20_000, () => session.moveIn(old));
        session.resume("old", 50_000, 40);
      },
      [["a", "old"]],
    ),
  );

  it.effect.each([
    { name: "back an hour", restoredAtMs: null },
    { name: "back an hour until it was transcribed", restoredAtMs: 73_000 },
  ])("sends what is said after the clock was set $name", ({ restoredAtMs }) =>
    waits((session) => {
      session.at(15_000, () => session.adjustClock(-3_600_000));
      if (restoredAtMs !== null) {
        session.at(restoredAtMs, () => session.adjustClock(3_600_000));
      }
      session.dictate(fresh);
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
  const folder = (id: string, audioBytes: number, createdAtMs: number): RetryCandidate => {
    return { id, imported: false, audioBytes, createdAtMs, finishedAtMs: createdAtMs + 1 };
  };
  const again = (audioBytes: number, at = 10, id = "again") => {
    return { ...folder(id, audioBytes, at), imported: true };
  };
  const two = folder("two", 300, 5);
  const running = { ...two, finishedAtMs: null };
  const later = folder("two", 300, 20);

  it.each([
    { name: "is a copy", others: [again(300)], match: "again" },
    { name: "is a byte longer", others: [again(301)], match: null },
    { name: "is older than itself", others: [again(300, 0)], match: null },
    { name: "is as long as another one", others: [two, again(300)], match: "ambiguous" },
    { name: "comes twice", others: [again(300), again(300, 20, "b")], match: "ambiguous" },
    { name: "is as long as a running one", others: [running, again(300)], match: "again" },
    { name: "is older than another one", others: [again(300), later], match: "again" },
  ])("matches a recording to an import that $name", ({ others, match }) => {
    const one = folder("one", 300, 0);
    const found = findRetry({ id: "one", audioBytes: 300, finishedAtMs: 1 }, [one, ...others]);
    assert.equal(typeof found === "object" ? (found?.id ?? null) : found, match);
  });
});
