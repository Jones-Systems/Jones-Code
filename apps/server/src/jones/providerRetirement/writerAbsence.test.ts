import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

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
