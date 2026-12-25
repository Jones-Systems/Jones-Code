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
import { wav } from "./superwhisperTestFiles.ts";

const START = 1_800_000_000_000;
const STEP_MS = 2_000;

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

interface SimulatedFolder {
  readonly id: string;
  readonly text: string;
  readonly growth: number;
  readonly transcribeMs: number;
  mtimeMs: number;
  wavMtimeMs: number | null;
  seconds: number;
  open: boolean;
  finished: boolean;
}

/** Superwhisper's folders, Jarvis's imports and the capture service, all on one simulated clock. */
const makeSession = Effect.fnUntraced(function* () {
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
    if (birth !== undefined && result.kind === "ready") result.stats.birthtimeMs = birth;
    return result;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

  const sent: Array<readonly [string, string]> = [];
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
              if (event.type !== "delivery-ready" || event.delivery.target.kind !== "thread")
                return;
              sent.push([event.delivery.target.threadId, event.delivery.text]);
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
  const create = async (
    folder: Pick<SimulatedFolder, "id" | "text" | "growth" | "transcribeMs">,
  ) => {
    const path = NodePath.join(dir, folder.id);
    births.set(path, wall());
    folders.set(folder.id, {
      ...folder,
      mtimeMs: wall(),
      wavMtimeMs: null,
      seconds: 0,
      open: true,
      finished: false,
    });
    await NodeFSP.mkdir(path);
  };
  const writeAudio = async (id: string, seconds: number, open: boolean) => {
    const folder = folders.get(id)!;
    await put(id, "output.wav", wav(seconds, open));
    if (folder.wavMtimeMs === null) folder.mtimeMs = wall();
    Object.assign(folder, { seconds, open, wavMtimeMs: wall() });
  };
  const finish = async (id: string, text: string) => {
    const folder = folders.get(id)!;
    const duration = folder.seconds * 1_000;
    await put(id, "meta.json", JSON.stringify({ rawResult: text, modeName: "Voice", duration }));
    Object.assign(folder, { finished: true, mtimeMs: wall() });
  };

  // Jarvis imports one finished long recording at a time, while `superwhisper_activity.py` is idle.
  const toImport: SimulatedFolder[] = [];
  let importing: SimulatedFolder | null = null;
  const busy = ({ wavMtimeMs, mtimeMs, open, finished }: SimulatedFolder) =>
    wavMtimeMs === null || open
      ? wall() - (wavMtimeMs ?? mtimeMs) < 240_000
      : !finished && wall() - wavMtimeMs < 120_000;
  const runJarvis = async () => {
    if (importing && !folders.get(importing.id)!.finished) return;
    importing = null;
    if ([...folders.values()].some(busy)) return;
    const source = toImport.shift();
    if (!source) return;
    const id = `import-of-${source.id}`;
    await create({ ...source, id });
    importing = folders.get(id)!;
    at(time + 2_000, () => writeAudio(id, source.seconds + source.growth, false));
    at(time + 2_000 + source.transcribeMs, () => finish(id, `${source.text}, in full`));
  };

  return {
    sent,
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
    detects: Effect.map(service.detectRecording, ({ available }) => available),
    /** Records from `start`. A cancelled recording stops being written, or loses its folder. */
    record: (
      recording: Pick<SimulatedFolder, "id" | "text" | "growth" | "transcribeMs"> & {
        readonly start: number;
        readonly seconds: number;
        readonly flushMs: number;
        readonly cancelled?: "left" | "deleted" | undefined;
      },
    ) => {
      const { id, start, seconds, flushMs, cancelled } = recording;
      const end = start + seconds * 1_000 + 300;
      at(start, () => create(recording));
      for (let when = start + Math.min(flushMs, 15_000); when < end; when += flushMs) {
        at(when, () => writeAudio(id, (when - start) / 1_000, true));
      }
      if (cancelled === "left") return;
      if (cancelled === "deleted") {
        at(end, () => {
          folders.delete(id);
          return NodeFSP.rm(NodePath.join(dir, id), { recursive: true });
        });
        return;
      }
      at(end, () => writeAudio(id, seconds, false));
      at(end + recording.transcribeMs, async () => {
        await finish(id, recording.text);
        if (seconds > 270) toImport.push(folders.get(id)!);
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

/** One owner's session: thread A is armed for the first recording and thread B for the second. */
const playSession = Effect.fnUntraced(function* (seed: number) {
  const { chance, between } = seeded(seed);
  const session = yield* makeSession();
  // A second recording of 20 minutes would outlast the limit on holding back a finished message.
  const seconds = () => (chance(0.5) ? between(3, 200) : between(271, chance(0.2) ? 1_000 : 560));
  const shape = () => ({
    growth: chance(0.3) ? between(5, 30) : 0,
    transcribeMs: between(1_000, 57_000),
    flushMs: between(1_000, 20_000),
  });
  const disturbance = (["none", "clock", "sleep", "left", "deleted"] as const)[seed % 5]!;
  // Armed after it stopped, a recording shorter than this looks imported if the clock went back 3 s.
  const shortest = disturbance === "clock" ? 13 : 0;
  const one = { id: "one", text: "one", seconds: Math.max(shortest, seconds()), ...shape() };
  const two = {
    id: "two",
    text: "two",
    seconds: chance(0.2) ? one.seconds + 14 : seconds(),
    ...shape(),
  };

  let start = 5_000;
  if (disturbance === "left" || disturbance === "deleted") {
    const cancelled = { ...one, id: "cancelled", text: "cancelled", seconds: between(20, 60) };
    session.record({ ...cancelled, start, cancelled: disturbance });
    yield* session.runUntil(start + between(-3, 15) * 1_000);
    yield* session.arm("a");
    start += (cancelled.seconds + between(1, 40)) * 1_000;
  }
  session.record({ ...one, start });
  const stopped = start + one.seconds * 1_000 + 300;
  const pauseMs = between(1, 90) * 1_000;
  session.record({ ...two, start: stopped + pauseMs });
  const secondStops = stopped + pauseMs + two.seconds * 1_000;
  if (disturbance === "clock") {
    session.at(between(start, stopped), () => session.adjustClock(between(-3, 4) * 1_000));
  } else if (disturbance === "sleep") {
    session.at(between(start, secondStops), () => session.sleep(between(5, 50) * 60_000));
  }

  // A is armed before the first recording, during it, or while it is being transcribed.
  if (session.now() === 0) {
    const last = chance(0.3) ? stopped + one.transcribeMs : stopped;
    const when = chance(0.5) ? 1_000 : between(start + 16_000, Math.max(last, start + 17_000));
    yield* session.runUntil(Math.min(when, stopped + one.transcribeMs - 500));
    // After a sleep, a recording only counts again once Superwhisper has written to it.
    if (when > start && disturbance !== "sleep") assert.isTrue(yield* session.detects);
    yield* session.arm("a");
  }
  // B is armed at any time after that, until its own recording is about to stop.
  yield* session.runUntil(
    between(session.now() + 500, Math.max(session.now() + 501, secondStops - 500)),
  );
  yield* session.arm("b");
  const last = secondStops + two.transcribeMs;
  while (session.sent.length < 2 && session.now() < last + 1_500_000) {
    yield* session.runUntil(session.now() + 20_000);
  }
  yield* session.runUntil(session.now() + 200_000);

  // Only recordings of nearly the same length may fall back to their own first transcripts.
  const alike = Math.abs(one.seconds - two.seconds) <= 31;
  const right = (threadId: string, { text, seconds }: typeof one) => {
    const got = session.sent.filter(([to]) => to === threadId).map(([, words]) => words);
    const full = `${text}, in full`;
    const expected = seconds <= 270 ? [text] : [full, ...(alike ? [text] : [])];
    return got.length === 1 && expected.includes(got[0]!);
  };
  const correct = right("a", one) && right("b", two);
  return correct ? [] : [{ seed, disturbance, one, two, sent: session.sent }];
});

describe("a simulated Superwhisper session", () => {
  it.effect.each(Array.from({ length: 25 }, (_, seed) => seed))(
    "sends every recording once, to its own thread (seed %s)",
    (seed) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* playSession(seed), []);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
