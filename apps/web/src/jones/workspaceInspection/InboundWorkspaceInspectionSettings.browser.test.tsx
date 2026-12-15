/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  WORKSPACE_INSPECTION_VERSION,
  type SetSourceReadGrantInput,
  type SourceReadGrant,
} from "@t3tools/contracts/jones/workspaceInspection";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { InboundWorkspaceInspectionSettings } from "./InboundWorkspaceInspectionSettings";

const fixture = vi.hoisted(() => ({
  grants: null as unknown,
  registry: null as unknown,
  updates: [] as SetSourceReadGrantInput[],
  supported: true,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: {
      environment: {
        capabilities: {
          workspaceInspectionVersion: fixture.supported ? WORKSPACE_INSPECTION_VERSION : undefined,
        },
      },
    },
  })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    {
      id: ProjectId.make("private"),
      title: "Private project",
      environmentId: EnvironmentId.make("laptop"),
    },
    {
      id: ProjectId.make("foreign"),
      title: "VPS project",
      environmentId: EnvironmentId.make("vps"),
    },
  ]) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("@t3tools/client-runtime/jones/workspaceInspection"), async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const grantSource = Atom.make(AsyncResult.initial());
  const query = Atom.make((get) => get(grantSource));
  fixture.grants = grantSource;
  const writable = Atom.make(true);
  return {
    createWorkspaceInspectionAtoms: (() => ({
      grants: () => query,
      setGrant: { permissionAtom: () => writable },
    })) as never,
  };
});
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() =>
    async ({ input }: { readonly input: SetSourceReadGrantInput }) => {
      fixture.updates.push(input);
      const registry = fixture.registry as AtomRegistry.AtomRegistry;
      const current = registry.get(grants);
      if (current._tag !== "Success") throw new Error("Fixture grant was not loaded");
      const [previous] = current.value.grants;
      const grant = {
        ...previous!,
        enabled: input.enabled,
        excludedProjectIds: input.excludedProjectIds,
        revision: input.expectedRevision + 1,
        updatedAt: DateTime.makeUnsafe("2026-12-02T12:00:00Z"),
      };
      // The next list result reflects the receiving host's acknowledged change.
      registry.set(grants, AsyncResult.success({ grants: [grant] }));
      return AsyncResult.success(grant);
    }) as never,
}));

const grants = fixture.grants as Atom.Writable<
  AsyncResult.AsyncResult<{ grants: SourceReadGrant[] }, never>
>;
const laptop = EnvironmentId.make("laptop");
const peer = AuthSessionId.make("paired-vps");
const label = "Allow reading thread worktrees (read-only)";

it("starts off and preserves project exclusions through opt-in and revocation", async () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  fixture.registry = registry;
  fixture.updates = [];
  registry.set(
    grants,
    AsyncResult.success({
      grants: [
        {
          sessionId: peer,
          label: "Fixture VPS",
          enabled: false,
          revision: 0,
          updatedAt: null,
          excludedProjectIds: [],
        },
      ],
    }),
  );
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <InboundWorkspaceInspectionSettings environmentId={laptop} />
    </RegistryContext.Provider>,
  );
  // Peer grants sit in a closed disclosure whose summary counts the allowed peers.
  await screen.getByRole("button", { name: /^Inbound worktree access\s*0 of 1 allowed$/ }).click();
  const toggle = screen.getByRole("switch", { name: label });
  await expect.element(toggle).not.toBeChecked();
  await screen.getByText("Excluded projects").click();
  await screen.getByRole("checkbox", { name: "Private project" }).click();
  await expect.element(screen.getByRole("checkbox", { name: "Private project" })).toBeChecked();
  expect(screen.getByText("VPS project").query()).toBeNull();
  await toggle.click();
  await expect.element(toggle).toBeChecked();
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  expect(fixture.updates).toEqual([
    { sessionId: peer, expectedRevision: 0, enabled: false, excludedProjectIds: ["private"] },
    { sessionId: peer, expectedRevision: 1, enabled: true, excludedProjectIds: ["private"] },
    { sessionId: peer, expectedRevision: 2, enabled: false, excludedProjectIds: ["private"] },
  ]);
});
