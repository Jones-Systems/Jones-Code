import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { buildThreadListItems } from "@t3tools/client-runtime/state/thread-list";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListRowItems } from "../threads/threadList";
import { projectMobileWorkstreamList } from "./listProjection";

const NOW = "2026-06-02T00:00:00.000Z";
const environmentId = EnvironmentId.make("environment-1");
const thread = (id: string) =>
  makeThreadShellFixture({ environmentId, id: ThreadId.make(id), title: id });
const key = (item: EnvironmentThreadShell) => JSON.stringify([item.environmentId, item.id]);
const rows = (threads: readonly EnvironmentThreadShell[]) =>
  buildThreadListRowItems({
    ...buildThreadListItems({ threads, environmentId: null, searchQuery: "", now: NOW }),
    pendingTasks: [],
  });

describe("mobile Workstream Unassigned labeling", () => {
  const grouped = thread("grouped");
  const confirmed = thread("confirmed");
  const unknown = thread("unknown");
  const projection = {
    enabled: true,
    groups: [
      { key: "delivery", name: "Delivery", color: "#123456", threadKeys: new Set([key(grouped)]) },
    ],
    collapsedKeys: new Set<string>(),
    secondaryLabelsByKey: new Map<string, readonly string[]>(),
  };
  const headers = (items: ReturnType<typeof projectMobileWorkstreamList>) =>
    items.flatMap((item) => (item.type === "list-workstream" ? [[item.name, item.count]] : []));

  it("labels only index-confirmed rows Unassigned and the rest Assignment unknown", () => {
    expect(
      headers(
        projectMobileWorkstreamList(rows([grouped, confirmed, unknown]), {
          ...projection,
          confirmedUnassignedKeys: new Set([key(confirmed)]),
        }),
      ),
    ).toEqual([
      ["Unassigned", 1],
      ["Delivery", 1],
      ["Assignment unknown", 1],
    ]);
  });

  it("never shows confirmed Unassigned without an index, and keeps grouped rows visible", () => {
    expect(
      headers(
        projectMobileWorkstreamList(rows([grouped, confirmed, unknown]), {
          ...projection,
          confirmedUnassignedKeys: new Set(),
        }),
      ),
    ).toEqual([
      ["Delivery", 1],
      ["Assignment unknown", 2],
    ]);
  });

  it("keeps the single Unassigned group for callers without assignment evidence", () => {
    expect(headers(projectMobileWorkstreamList(rows([grouped, unknown]), projection))).toEqual([
      ["Unassigned", 1],
      ["Delivery", 1],
    ]);
  });

  it("shows only the selected and routed members while a Workstream is collapsed", () => {
    const selected = thread("selected");
    const routed = thread("routed");
    const input = rows([grouped, selected, routed]).map((item) =>
      item.type === "list-thread" ? { ...item, canMoveUp: true, canMoveDown: true } : item,
    );
    const collapsed = {
      ...projection,
      groups: [
        { ...projection.groups[0]!, threadKeys: new Set([grouped, selected, routed].map(key)) },
      ],
      collapsedKeys: new Set(["delivery"]),
      selectedThreadKey: `${selected.environmentId}:${selected.id}`,
      routedUnseenThreadKeys: new Set([key(routed)]),
    };
    const result = projectMobileWorkstreamList(input, collapsed);
    expect(result[0]).toMatchObject({ type: "list-workstream", count: 3, expanded: false });
    expect(result.slice(1)).toHaveLength(2);
    expect(result.slice(1)).toEqual(
      expect.arrayContaining(
        [selected, routed].map((thread) =>
          expect.objectContaining({
            type: "list-thread",
            item: expect.objectContaining({ thread }),
            canMoveUp: false,
            canMoveDown: false,
          }),
        ),
      ),
    );
    const search = projectMobileWorkstreamList(input, { ...collapsed, searching: true });
    expect(search[0]).toMatchObject({ expanded: true });
    expect(search.slice(1)).toHaveLength(3);
    expect(search[1]).toMatchObject({ canMoveDown: true });

    expect(
      projectMobileWorkstreamList(input, { ...collapsed, routedUnseenThreadKeys: new Set() })
        .slice(1)
        .map((item) => (item.type === "list-thread" ? item.item.thread.id : item.key)),
    ).toEqual([selected.id]);

    expect(
      projectMobileWorkstreamList(input, {
        ...collapsed,
        routedUnseenThreadKeys: new Set(),
        alwaysShowThreadKeys: new Set([key(grouped)]),
      })
        .slice(1)
        .map((item) => (item.type === "list-thread" ? item.item.thread.id : item.key)),
    ).toEqual([grouped.id, selected.id]);
  });

  it("puts Working first, then pinned and workstream rows, and keeps the settled page last", () => {
    const working = thread("working");
    const pinned = { ...thread("pinned"), pinnedAt: NOW };
    const snoozed = { ...thread("snoozed"), snoozedUntil: "2026-06-03T00:00:00.000Z" };
    const settled = { ...thread("settled"), settledAt: NOW, settledOverride: "settled" as const };
    const older = {
      ...thread("older"),
      settledAt: "2026-06-01T00:00:00.000Z",
      settledOverride: "settled" as const,
    };
    const layout = buildThreadListItems({
      threads: [grouped, confirmed, unknown, working, pinned, snoozed, settled, older],
      environmentId: null,
      searchQuery: "",
      now: NOW,
      isWorking: (item) => item === working,
      workingShelfEnabled: true,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      settledLimit: 1,
    });
    const native = buildThreadListRowItems({
      ...layout,
      workingShelfExpanded: true,
      snoozedShelfExpanded: true,
      pendingTasks: [],
    });
    const sorted = projectMobileWorkstreamList(native, {
      ...projection,
      groups: [
        { ...projection.groups[0]!, threadKeys: new Set([grouped, pinned, working].map(key)) },
      ],
      routedUnseenThreadKeys: new Set([key(pinned), key(working)]),
      confirmedUnassignedKeys: new Set([key(confirmed)]),
    });
    expect(
      sorted.map((item) => (item.type === "list-thread" ? item.item.thread.id : item.key)),
    ).toEqual([
      "list-working-shelf",
      "working",
      "pinned",
      "list-workstream:unassigned",
      "confirmed",
      "list-workstream:delivery",
      "grouped",
      "list-workstream:assignment-unknown",
      "unknown",
      "list-snoozed-shelf",
      "snoozed",
      "list-settled-shelf",
      "settled",
    ]);
    expect(sorted[1]).toMatchObject({ inWorkingShelf: true });
    expect(sorted[2]).not.toHaveProperty("inWorkingShelf");
    expect(layout.hiddenSettledCount).toBe(1);
    expect(projectMobileWorkstreamList(native, { ...projection, enabled: false })[0]?.type).toBe(
      "list-working-shelf",
    );
  });
});
