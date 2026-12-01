import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { callerKeyNamespace } from "./callerKeyNamespace.ts";

const threadId = ThreadId.make("thread:caller");
const thread = (providerSessionId: string, subagent?: boolean) => ({
  threadId,
  providerSessionId,
  providerInstanceId: ProviderInstanceId.make("codex"),
  ...(subagent === undefined ? {} : { subagent }),
});

it("uses the thread namespace for a session-issued thread scope", () => {
  for (const credential of ["credential-1", "credential-2"])
    assert.equal(
      callerKeyNamespace({
        issuedAt: 1_700_000_000_000,
        requestNamespace: credential,
        thread: thread(credential),
      }),
      "thread:thread:caller",
    );
  assert.equal(
    callerKeyNamespace({
      issuedAt: 1,
      requestNamespace: "credential-3",
      thread: thread("credential-3", true),
    }),
    "thread:thread:caller:subagent",
  );
  assert.equal(
    callerKeyNamespace({
      issuedAt: 1,
      requestNamespace: "credential-4",
      thread: thread("credential-4", false),
    }),
    "thread:thread:caller",
  );
});

it("keeps the request namespace for synthetic, replayed and client scopes", () => {
  const cases = [
    // A client session has no thread.
    { issuedAt: 1, requestNamespace: "client:session", thread: undefined },
    // Handoff and remote-task scopes are synthetic and carry issuedAt 0.
    {
      issuedAt: 0,
      requestNamespace: `handoff:${threadId}`,
      thread: thread(`handoff:${threadId}`),
    },
    {
      issuedAt: 0,
      requestNamespace: `remote-task:${threadId}`,
      thread: thread("remote-task:child"),
    },
    // A persisted intent scope replays with issuedAt 0, even though it was session-issued.
    { issuedAt: 0, requestNamespace: "credential-1", thread: thread("credential-1") },
    // A namespace that is not the credential is already stable.
    { issuedAt: 1, requestNamespace: "admission-retry:record", thread: thread("credential-1") },
  ];
  for (const scope of cases) assert.equal(callerKeyNamespace(scope), scope.requestNamespace);
});
