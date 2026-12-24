import {
  personalThreadKey,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { recentWorkstreamName } from "./recentThreads";

const at = "2026-01-01T00:00:00.000Z";
const thread = makeThreadFixture({ title: "Recent" });

function stateWith(
  workstream: Partial<PersonalWorkstreamsState["workstreams"][number]>,
  assignedTo = "a",
): PersonalWorkstreamsState {
  return {
    workstreams: [
      {
        id: "a",
        name: "App Flow Setup",
        lifecycle: "active",
        color: null,
        orderKey: "a",
        createdAt: at,
        updatedAt: at,
        ...workstream,
      },
    ],
    assignmentsByThreadKey: new Map([
      [
        personalThreadKey(thread),
        { threadId: thread.id, workstreamId: assignedTo, revision: 1, updatedAt: at },
      ],
    ]),
    environments: [],
    pendingThreadKeys: new Set(),
    canCreate: false,
  };
}

it("names an open Workstream, including a snoozed one whose thread is awake", () => {
  expect(recentWorkstreamName(stateWith({}), thread)).toBe("App Flow Setup");
  expect(
    recentWorkstreamName(
      stateWith({ snoozedAt: at, snoozedUntil: "2999-01-01T00:00:00.000Z" }),
      thread,
    ),
  ).toBe("App Flow Setup");
});

it("names nothing for a closed, unknown or absent Workstream", () => {
  expect(recentWorkstreamName(stateWith({ lifecycle: "completed" }), thread)).toBeNull();
  expect(recentWorkstreamName(stateWith({}, "gone"), thread)).toBeNull();
  expect(
    recentWorkstreamName({ ...stateWith({}), assignmentsByThreadKey: new Map() }, thread),
  ).toBeNull();
});
