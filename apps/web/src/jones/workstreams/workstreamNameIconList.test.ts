import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkstreamNameIconProject } from "./WorkstreamNameIconPicker";
import {
  WORKSTREAM_NAME_ICON_VISIBLE_LIMIT,
  dedupeWorkstreamNameIconProjects,
  partitionWorkstreamNameIconProjects,
} from "./workstreamNameIconList";

function makeProject(projectKey: string, displayName: string): WorkstreamNameIconProject {
  return {
    projectKey,
    displayName,
    environmentId: "env-1" as EnvironmentId,
    workspaceRoot: `/tmp/${projectKey}`,
    title: displayName,
    faviconPath: null,
    projectIcon: null,
  };
}

describe("workstreamNameIconList", () => {
  it("deduplicates repeated display names while preserving highest-ranked order", () => {
    const projects = [
      makeProject("jones-code-1", "Jones-Code"),
      makeProject("codex-v3", "Codex-V3"),
      makeProject("jones-code-2", "Jones-Code"),
      makeProject("form-1", "Form"),
      makeProject("form-2", " form "),
    ];

    expect(
      dedupeWorkstreamNameIconProjects(projects, null).map((project) => project.projectKey),
    ).toEqual(["jones-code-1", "codex-v3", "form-1"]);
  });

  it("keeps the currently selected duplicate key as the representative for its name", () => {
    const projects = [
      makeProject("form-1", "Form"),
      makeProject("form-2", "Form"),
      makeProject("hq", "HQ"),
    ];

    expect(
      dedupeWorkstreamNameIconProjects(projects, "form-2").map((project) => project.projectKey),
    ).toEqual(["form-2", "hq"]);
  });

  it("partitions into top 10 primary items and overflow, promoting a selected overflow item", () => {
    const projects = Array.from({ length: 14 }, (_, index) =>
      makeProject(`proj-${index + 1}`, `Project ${index + 1}`),
    );

    const defaultPartition = partitionWorkstreamNameIconProjects(projects, null);
    expect(defaultPartition.primary).toHaveLength(WORKSTREAM_NAME_ICON_VISIBLE_LIMIT);
    expect(defaultPartition.overflow).toHaveLength(4);

    const selectedOverflowPartition = partitionWorkstreamNameIconProjects(projects, "proj-13");
    expect(selectedOverflowPartition.primary.map((project) => project.projectKey)).toContain(
      "proj-13",
    );
    expect(selectedOverflowPartition.overflow.map((project) => project.projectKey)).not.toContain(
      "proj-13",
    );
  });
});
