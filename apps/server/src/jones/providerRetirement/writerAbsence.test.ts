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
  presence.issue("generation-issued-here", {});
  presence.attach(runtime, threadId);
  // The runtime attached the thread, so even an earlier process's generation stays unknown.
  assert.isFalse(prove({ runtime, runtimeGeneration: "earlier-process-generation" }));
  // A replacement under the same key never attached it.
  assert.isTrue(prove({ runtime: replacement, runtimeGeneration: "earlier-process-generation" }));
  assert.isFalse(prove({ runtime: replacement, runtimeGeneration: "generation-issued-here" }));
  assert.isFalse(prove({ runtime: replacement, runtimeGeneration: undefined }));
  assert.isTrue(prove({ runtime: undefined, runtimeGeneration: "generation-issued-here" }));
});

it("proves only the exact generation of a session whose adapter vouches for its close", () => {
  const presence = makeWriterPresence();
  const threadId = ThreadId.make("held-thread");
  const ended = (
    runtimeGeneration: string | undefined,
    facts: { readonly runtime?: object; readonly retirementPending?: boolean } = {},
  ) =>
    presence.provablyEnded({
      threadId,
      runtimeGeneration,
      retirementPending: facts.retirementPending ?? false,
      runtime: facts.runtime,
    });
  const local = { runtime: { closeProvesNativeExit: true } };
  const external = { runtime: {} };
  const neverOpened = { runtime: undefined };
  presence.issue("local", local);
  presence.issue("external", external);
  presence.issue("never-opened", neverOpened);
  // No live session is missing state, not evidence.
  assert.isFalse(ended("local"));
  for (const owner of [local, external, neverOpened]) presence.closed(owner);
  assert.isTrue(ended("local"));
  for (const generation of ["external", "never-opened", "earlier-process", undefined])
    assert.isFalse(ended(generation));
  // Another thread may reopen the session key; this thread attaching again is a new writer.
  const reopened = {};
  presence.attach(reopened, ThreadId.make("sibling"));
  assert.isTrue(ended("local", { runtime: reopened }));
  presence.attach(reopened, threadId);
  assert.isFalse(ended("local", { runtime: reopened }));
  assert.isFalse(ended("local", { retirementPending: true }));
});
