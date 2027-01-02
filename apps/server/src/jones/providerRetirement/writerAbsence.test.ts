import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { CHILD, ROOT } from "../../provider/acp/AntigravityChildWork.testkit.ts";
import { antigravitySubagentsMayOutliveClose } from "./antigravitySubagents.ts";
import { makeWriterPresence, writerProvablyAbsent } from "./writerAbsence.ts";

it("proves a writer absent once its session has no runtime and nothing is retiring", () => {
  for (const generationIssuedHere of [undefined, true, false])
    assert.isTrue(
      writerProvablyAbsent({
        retirementPending: false,
        liveSession: undefined,
        generationIssuedHere,
      }),
    );
});

it("keeps a writer unknown while any retirement of its session or thread is pending", () => {
  for (const liveSession of [undefined, { everHeldThread: false }, { everHeldThread: true }])
    for (const generationIssuedHere of [undefined, true, false])
      assert.isFalse(
        writerProvablyAbsent({ retirementPending: true, liveSession, generationIssuedHere }),
      );
});

it("never proves absence against a live runtime that ever held the thread", () => {
  for (const generationIssuedHere of [undefined, true, false])
    assert.isFalse(
      writerProvablyAbsent({
        retirementPending: false,
        liveSession: { everHeldThread: true },
        generationIssuedHere,
      }),
    );
});

it("clears a reused session key only for a generation an earlier server process issued", () => {
  const reused = { retirementPending: false, liveSession: { everHeldThread: false } };
  assert.isTrue(writerProvablyAbsent({ ...reused, generationIssuedHere: false }));
  assert.isFalse(writerProvablyAbsent({ ...reused, generationIssuedHere: true }));
  assert.isFalse(writerProvablyAbsent({ ...reused, generationIssuedHere: undefined }));
});

it("remembers issued generations and attachments for the life of each runtime", () => {
  const presence = makeWriterPresence();
  const runtime = {};
  const replacement = {};
  const threadId = ThreadId.make("stuck-thread");
  const prove = (input: {
    readonly runtime: object | undefined;
    readonly runtimeGeneration: string | undefined;
  }) => presence.provablyAbsent({ ...input, threadId, retirementPending: false });
  presence.issue("generation-issued-here");
  presence.attach(runtime, threadId);
  // The runtime attached the thread, so even an earlier process's generation stays unknown.
  assert.isFalse(prove({ runtime, runtimeGeneration: "earlier-process-generation" }));
  // A replacement under the same key never attached it.
  assert.isTrue(prove({ runtime: replacement, runtimeGeneration: "earlier-process-generation" }));
  assert.isFalse(prove({ runtime: replacement, runtimeGeneration: "generation-issued-here" }));
  assert.isFalse(prove({ runtime: replacement, runtimeGeneration: undefined }));
  assert.isTrue(prove({ runtime: undefined, runtimeGeneration: "generation-issued-here" }));
});

const GRANDCHILD = "99999999-9999-4000-8000-999999999999";
const LAUNCHED = { timestamp: "2026-12-06T23:13:53.264Z", content: "Run the task." };

/** The records `agy` keeps below `brain/` for a child that ROOT launched and that is running. */
const childRecords = (input: {
  readonly reported?: boolean | undefined;
  readonly swarm?: Readonly<Record<string, unknown>> | undefined;
}): Record<string, unknown> => ({
  [`${ROOT}/.system_generated/subagents/${CHILD}.json`]: {
    conversationId: CHILD,
    subagentDescriptor: { typeName: "self", role: "self" },
    state: "SUBAGENT_STATE_ALIVE",
  },
  [`${CHILD}/.system_generated/messages/launch.json`]: {
    id: "launch",
    sender: ROOT,
    recipient: CHILD,
    priority: "MESSAGE_PRIORITY_HIGH",
    ...LAUNCHED,
  },
  [`${CHILD}/.system_generated/messages/read.json`]: { launch: true },
  [`${CHILD}/.system_generated/logs/transcript.jsonl`]: {
    step_index: 0,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: LAUNCHED.timestamp,
    content: LAUNCHED.content,
  },
  ...(input.reported && {
    [`${ROOT}/.system_generated/messages/child-report.json`]: {
      id: "child-report",
      sender: CHILD,
      timestamp: "2026-12-06T23:20:00.000Z",
      content: "Final report",
    },
  }),
  ...(input.swarm && {
    [`${ROOT}/.system_generated/swarm/members.json`]: {
      members: {
        monitor: {
          conversation_id: CHILD,
          phase: "RUNNING",
          wake_mode: "working",
          ...input.swarm,
        },
      },
    },
  }),
});

it.layer(NodeServices.layer)("antigravitySubagentsMayOutliveClose", (it) => {
  // `write` and `remove` change one path below `brain/`.
  it.effect.each<{
    readonly name: string;
    readonly mayWork: boolean;
    readonly reported?: boolean;
    readonly swarm?: Readonly<Record<string, unknown>>;
    readonly write?: readonly [path: string, body: string];
    readonly remove?: string;
  }>([
    { name: "a working child", mayWork: true },
    { name: "a child that reported", reported: true, mayWork: false },
    { name: "a killed worker", swarm: { killed: true }, mayWork: false },
    { name: "a working worker", swarm: {}, mayWork: true },
    { name: "a worker in an unknown state", swarm: { wake_mode: "later" }, mayWork: true },
    {
      name: "a damaged child record",
      reported: true,
      write: [`${ROOT}/.system_generated/subagents/${CHILD}.json`, "{"],
      mayWork: true,
    },
    {
      name: "a record that names no child",
      reported: true,
      write: [`${ROOT}/.system_generated/subagents/not an id.json`, "{}"],
      mayWork: true,
    },
    {
      name: "a damaged child inbox",
      reported: true,
      write: [`${CHILD}/.system_generated/messages/launch.json`, "{"],
      mayWork: true,
    },
    { name: "a missing child inbox", reported: true, remove: CHILD, mayWork: true },
    {
      name: "a damaged parent inbox",
      reported: true,
      write: [`${ROOT}/.system_generated/messages/other.json`, "{"],
      mayWork: true,
    },
    {
      name: "a damaged roster",
      reported: true,
      write: [`${ROOT}/.system_generated/swarm/members.json`, "{"],
      mayWork: true,
    },
    {
      name: "a damaged grandchild record",
      reported: true,
      write: [`${CHILD}/.system_generated/subagents/${GRANDCHILD}.json`, "{"],
      mayWork: true,
    },
    {
      name: "no child records",
      remove: `${ROOT}/.system_generated/subagents`,
      mayWork: false,
    },
  ])("$name: may outlive the close = $mayWork", ({ write, remove, mayWork, ...records }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-absence-" });
      const brain = path.join(profileDirectory, "antigravity-acp", "brain");
      const put = (name: string, body: string) => {
        const file = path.join(brain, name);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, body)));
      };
      for (const [name, record] of Object.entries(childRecords(records)))
        yield* put(name, `${JSON.stringify(record)}\n`);
      if (remove !== undefined) yield* fs.remove(path.join(brain, remove), { recursive: true });
      if (write !== undefined) yield* put(...write);
      assert.equal(
        yield* antigravitySubagentsMayOutliveClose({ profileDirectory, sessionId: ROOT }),
        mayWork,
      );
    }),
  );
});
