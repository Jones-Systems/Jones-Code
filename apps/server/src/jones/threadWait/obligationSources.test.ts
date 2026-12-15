import { ObligationId, ObligationKind } from "@t3tools/contracts/jones/threadWait";
import { describe, expect, it } from "@effect/vitest";

import {
  readObligationSources,
  type ObligationSource,
  type ObligationSourceRegistry,
} from "./obligationSources.ts";
import { projectThreadWait } from "./projectThreadWait.ts";

// Null stands for a store that could not be read when the snapshot was taken.
interface Snapshot {
  readonly tasks: ReadonlyArray<string> | null;
  readonly questions: ReadonlyArray<string> | null;
  readonly watchedPullRequests: ReadonlyArray<string> | null;
}

const sourceOf = (
  kinds: ReadonlyArray<ObligationKind>,
  select: (snapshot: Snapshot) => ReadonlyArray<string> | null,
): ObligationSource<Snapshot> => ({
  kinds,
  read: (snapshot) => {
    const ids = select(snapshot);
    const kind = kinds[0];
    return ids === null || kind === undefined
      ? { status: "unavailable" }
      : { status: "observed", obligations: ids.map((id) => ({ id: ObligationId.make(id), kind })) };
  },
});

const tasks = sourceOf(["delegated_task"], (snapshot) => snapshot.tasks);
const questions = sourceOf(["owner_question", "owner_approval"], (snapshot) => snapshot.questions);
const pullRequests = sourceOf(
  ["pr_checks", "pr_merge"],
  (snapshot) => snapshot.watchedPullRequests,
);
const registry: ObligationSourceRegistry<Snapshot> = [tasks, questions, pullRequests];
const vouched = ["delegated_task", "owner_question", "owner_approval", "pr_checks", "pr_merge"];
const unvouched = ObligationKind.literals.filter((kind) => !vouched.includes(kind));

const snapshot: Snapshot = {
  tasks: ["task-1", "task-2"],
  questions: [],
  watchedPullRequests: ["pr-41"],
};

describe("readObligationSources", () => {
  it("reads every source and leaves the kinds nothing vouches for unobserved", () => {
    const input = readObligationSources(registry, snapshot);
    expect(input.obligations).toEqual([
      { id: "task-1", kind: "delegated_task" },
      { id: "task-2", kind: "delegated_task" },
      { id: "pr-41", kind: "pr_checks" },
    ]);
    expect(input.unobservedKinds).toEqual(unvouched);
    expect(projectThreadWait(input)).toMatchObject({
      primary: "waiting_on_ci",
      summary: "Waiting on CI: Pull request checks",
      counts: { total: 3, waitingOnCi: 1, waitingOnChildren: 2 },
      coverage: { complete: false, unobservedKinds: unvouched },
    });
  });

  it("treats a source that cannot answer as unobserved instead of empty", () => {
    const input = readObligationSources(registry, { ...snapshot, tasks: null });
    expect(input.obligations).toEqual([{ id: "pr-41", kind: "pr_checks" }]);
    expect(input.unobservedKinds).toEqual(["delegated_task", ...unvouched]);
    const state = projectThreadWait(
      readObligationSources(registry, { tasks: null, questions: null, watchedPullRequests: [] }),
    );
    expect(state.primary).toBeNull();
    expect(state.summary).toBe("No wait observed, but coverage is incomplete");
    expect(state.coverage.unobservedKinds).toEqual(
      ObligationKind.literals.filter((kind) => kind !== "pr_checks" && kind !== "pr_merge"),
    );
  });

  it("observes a kind only when every source vouching for it answered", () => {
    const peerTasks = sourceOf(["delegated_task"], () => null);
    const input = readObligationSources([tasks, peerTasks], snapshot);
    expect(input.obligations).toHaveLength(2);
    expect(input.unobservedKinds).toContain("delegated_task");
    const answered = readObligationSources(
      [tasks, sourceOf(["delegated_task"], () => [])],
      snapshot,
    );
    expect(answered.unobservedKinds).not.toContain("delegated_task");
  });

  it("keeps an obligation of a kind its source does not vouch for", () => {
    const stray: ObligationSource<Snapshot> = {
      kinds: ["delegated_task"],
      read: () => ({
        status: "observed",
        obligations: [{ id: ObligationId.make("hold-1"), kind: "guard_hold" }],
      }),
    };
    const input = readObligationSources([stray], snapshot);
    expect(input.unobservedKinds).toContain("guard_hold");
    expect(projectThreadWait(input)).toMatchObject({
      primary: "needs_owner_input",
      action: { obligationId: "hold-1", obligationKind: "guard_hold" },
      coverage: { complete: false },
    });
  });

  it("covers the whole taxonomy only when every kind has an answering source", () => {
    expect(readObligationSources([], snapshot)).toEqual({
      obligations: [],
      unobservedKinds: ObligationKind.literals,
    });
    const everything = sourceOf(ObligationKind.literals, () => []);
    const state = projectThreadWait(readObligationSources([everything], snapshot));
    expect(state.coverage).toEqual({ complete: true, unobservedKinds: [] });
    expect(state.summary).toBe("Not waiting");
  });
});
