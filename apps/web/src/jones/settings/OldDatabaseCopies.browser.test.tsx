import { RegistryProvider } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { InstallCopiesStatus } from "@t3tools/contracts/jones/installCopies";
import { AsyncResult } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { serverEnvironment } from "~/state/server";
import { render } from "../../../test/render";
import { OldDatabaseCopies } from "./OldDatabaseCopies";

const machine = (id: string, installRetention: "propose" | "retire", installCopies = true) => ({
  environmentId: id as EnvironmentId,
  label: id,
  serverConfig: {
    settings: { storageCleanup: { installRetention } },
    environment: { capabilities: { installCopies } },
  } as never,
});
const answer = (id: string, status: InstallCopiesStatus | null) =>
  [
    serverEnvironment.installCopies({ environmentId: id as EnvironmentId, input: {} }),
    AsyncResult.success(status),
  ] as const;
const report: InstallCopiesStatus = {
  checkedAt: "2026-12-01T00:00:00.000Z",
  status: "proposed",
  copies: { offered: 2, offeredBytes: 4e9, keptBytes: 2e9, uncovered: 0, uncoveredBytes: 0 },
  removed: 0,
  removedBytes: 0,
};
const { copies: _, ...uncounted } = report;

it("shows each machine's copies under its own approval and skips machines with none", async () => {
  const screen = await render(
    <RegistryProvider
      initialValues={[
        answer("laptop", report),
        answer("desk", { ...uncounted, status: "held", reason: "Unsettled warm recovery." }),
        answer("server", null),
        // An older server that never advertised the read stays out even if an answer is cached.
        answer("older", report),
      ]}
    >
      <OldDatabaseCopies
        environments={[
          machine("laptop", "retire"),
          machine("desk", "propose"),
          machine("server", "propose"),
          machine("older", "propose", false),
        ]}
      />
    </RegistryProvider>,
  );
  await expect.element(screen.getByText("Old database copies on laptop")).toBeVisible();
  await expect.element(screen.getByText("2 old copies (4.0 GB) can be removed.")).toBeVisible();
  await expect
    .element(screen.getByText("Removal starts about a minute after Jones Code next starts."))
    .toBeVisible();
  await expect.element(screen.getByText("Old database copies on desk")).toBeVisible();
  await expect.element(screen.getByText(/Cleanup is stuck/)).toBeVisible();
  await expect.element(screen.getByText("Detail: Unsettled warm recovery.")).toBeVisible();
  expect(screen.getByText(/copies on (server|older)/).elements()).toEqual([]);
});
