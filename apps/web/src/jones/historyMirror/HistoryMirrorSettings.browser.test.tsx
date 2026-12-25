/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { RegistryContext } from "@effect/atom-react";
import { AuthAccessReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  HistoryMirrorError,
  THREAD_HISTORY_MIRROR_VERSION,
  type HistoryMirrorGrant,
  type HistoryMirrorRoute,
  type HistoryMirrorSubscription,
} from "@t3tools/contracts/jones/historyMirror";
import {
  WORKTREE_PUBLISH_VERSION,
  type WorktreePublishPolicySnapshot,
} from "@t3tools/contracts/jones/worktreePublish";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { worktreePublishApi } from "../worktreePublish/api";
import { WorktreePublishSettings } from "../worktreePublish/WorktreePublishSettings";
import { HistoryMirrorSettings } from "./HistoryMirrorSettings";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const isoAt = (offsetSeconds: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetSeconds * 1000));

interface Call {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

const fixture = vi.hoisted(() => ({
  supported: true,
  deniedScopes: [] as string[],
  registry: null as unknown,
  grantsAtom: null as unknown,
  subscriptionsAtom: null as unknown,
  routesAtom: null as unknown,
  writableAtom: null as unknown,
  queried: [] as string[],
  calls: [] as Call[],
  failure: null as unknown,
  confirmations: [] as string[],
  confirmAnswer: true,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => ({
    serverConfig: {
      environment: {
        capabilities: {
          threadHistoryMirrorVersion: fixture.supported ? THREAD_HISTORY_MIRROR_VERSION : undefined,
          worktreePublishVersion: WORKTREE_PUBLISH_VERSION,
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
  useEnvironmentScope: ((_environmentId: string, scope: string) =>
    !fixture.deniedScopes.includes(scope)) as never,
}));
vi.mock(import("~/hooks/useNowMinute"), () => ({ useNowMinute: () => "2026-12-07T12:00" }));
vi.mock(import("~/confirmDialog"), async (original) => ({
  ...(await original()),
  requestConfirmDialog: ((message: string) => {
    fixture.confirmations.push(message);
    return Promise.resolve(fixture.confirmAnswer);
  }) as never,
}));
vi.mock(import("@t3tools/client-runtime/jones/historyMirror"), async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const list = <A,>(key: string, slot: "grantsAtom" | "subscriptionsAtom" | "routesAtom") => {
    const source = Atom.make(AsyncResult.initial<A>());
    fixture[slot] = source;
    const query = Atom.make((get) => get(source));
    return () => {
      fixture.queried.push(key);
      return query;
    };
  };
  const writable = Atom.make(true);
  fixture.writableAtom = writable;
  const command = (name: string) => ({ name, permissionAtom: () => writable });
  return {
    ...(await original()),
    createHistoryMirrorAtoms: (() => ({
      grants: list("grants", "grantsAtom"),
      subscriptions: list("subscriptions", "subscriptionsAtom"),
      routes: list("routes", "routesAtom"),
      setGrant: command("setGrant"),
      setSubscription: command("setSubscription"),
      syncNow: command("syncNow"),
      purgeMirror: command("purgeMirror"),
      setRoute: command("setRoute"),
    })) as never,
  };
});

const registry = () => fixture.registry as AtomRegistry.AtomRegistry;
const grantsAtom = () =>
  fixture.grantsAtom as Atom.Writable<
    AsyncResult.AsyncResult<{ grants: readonly HistoryMirrorGrant[] }, never>
  >;
const subscriptionsAtom = () =>
  fixture.subscriptionsAtom as Atom.Writable<
    AsyncResult.AsyncResult<{ subscriptions: readonly HistoryMirrorSubscription[] }, never>
  >;
const routesAtom = () =>
  fixture.routesAtom as Atom.Writable<
    AsyncResult.AsyncResult<{ routes: readonly HistoryMirrorRoute[] }, never>
  >;
const currentGrants = () => {
  const current = registry().get(grantsAtom());
  return current._tag === "Success" ? [...current.value.grants] : [];
};
const currentSubscriptions = () => {
  const current = registry().get(subscriptionsAtom());
  return current._tag === "Success" ? [...current.value.subscriptions] : [];
};
const currentRoutes = () => {
  const current = registry().get(routesAtom());
  return current._tag === "Success" ? [...current.value.routes] : [];
};
const setGrants = (grants: readonly HistoryMirrorGrant[]) =>
  registry().set(grantsAtom(), AsyncResult.success({ grants }));
const setSubscriptions = (subscriptions: readonly HistoryMirrorSubscription[]) =>
  registry().set(subscriptionsAtom(), AsyncResult.success({ subscriptions }));
const setRoutes = (routes: readonly HistoryMirrorRoute[]) =>
  registry().set(routesAtom(), AsyncResult.success({ routes }));

/** The receiving server's side of each command, enough to show the next list it would send. */
function apply(
  name: string,
  input: Record<string, unknown>,
): AsyncResult.AsyncResult<unknown, unknown> {
  if (fixture.failure !== null) {
    const failure = fixture.failure;
    fixture.failure = null;
    return AsyncResult.failure(Cause.fail(failure));
  }
  const patchSubscription = (source: unknown, patch: Partial<HistoryMirrorSubscription>) => {
    const next = currentSubscriptions().map((row) =>
      row.sourceEnvironmentId === source ? { ...row, ...patch } : row,
    );
    setSubscriptions(next);
    return next.find((row) => row.sourceEnvironmentId === source);
  };
  switch (name) {
    case "setGrant": {
      const previous = currentGrants().find((grant) => grant.sessionId === input.sessionId)!;
      const grant = {
        ...previous,
        allowMirrorSync: input.allowMirrorSync as boolean,
        allowOfflineMirrorRead: input.allowOfflineMirrorRead as boolean,
        excludedProjectIds: input.excludedProjectIds as ProjectId[],
        offlineRetentionDays: input.offlineRetentionDays as number,
        revision: (input.expectedRevision as number) + 1,
        updatedAt: isoAt(0),
      };
      setGrants(currentGrants().map((row) => (row.sessionId === grant.sessionId ? grant : row)));
      return AsyncResult.success(grant);
    }
    case "setSubscription": {
      const source = input.sourceEnvironmentId;
      const enabled = input.enabled as boolean;
      const known = currentSubscriptions().some((row) => row.sourceEnvironmentId === source);
      if (!known) setSubscriptions([...currentSubscriptions(), subscription(source as string)]);
      // Turning a mirror off deletes its copy, as the server does.
      return AsyncResult.success(
        patchSubscription(
          source,
          enabled
            ? { enabled }
            : {
                enabled,
                syncState: "idle",
                lastSyncedAt: null,
                leaseExpiresAt: null,
                threadCount: 0,
                storedBytes: 0,
              },
        ),
      );
    }
    case "syncNow":
      return AsyncResult.success(
        patchSubscription(input.sourceEnvironmentId, {
          syncState: "fresh",
          lastSyncedAt: isoAt(0),
          threadCount: 14,
        }),
      );
    case "purgeMirror":
      patchSubscription(input.sourceEnvironmentId, {
        syncState: "idle",
        lastSyncedAt: null,
        leaseExpiresAt: null,
        threadCount: 0,
        storedBytes: 0,
        evictedThreadCount: 0,
      });
      return AsyncResult.success({ purged: true });
    case "setRoute": {
      const source = input.sourceEnvironmentId as string;
      const others = currentRoutes().filter((route) => route.sourceEnvironmentId !== source);
      const route =
        input.mirrorEnvironmentId === null
          ? null
          : {
              sourceEnvironmentId: EnvironmentId.make(source),
              mirrorEnvironmentId: input.mirrorEnvironmentId as EnvironmentId,
              enabled: input.enabled as boolean,
              ticketExpiresAt: null,
              updatedAt: isoAt(0),
            };
      setRoutes(route === null ? others : [...others, route]);
      return AsyncResult.success({ route });
    }
    default:
      throw new Error(`Unexpected command ${name}`);
  }
}

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly name: string }) =>
    async ({ input }: { readonly input: Record<string, unknown> }) => {
      fixture.calls.push({ name: command.name, input });
      return apply(command.name, input);
    }) as never,
}));

const laptop = EnvironmentId.make("laptop");
const vps = EnvironmentId.make("vps");
const mini = EnvironmentId.make("mini");
const nas = EnvironmentId.make("nas");
const peer = AuthSessionId.make("paired-vps");

const link = (environmentId: EnvironmentId, label: string): PeerLinkSummary => ({
  environmentId,
  label,
  urls: [`https://${environmentId}.example.test`],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe(NOW),
  expiresAt: DateTime.makeUnsafe(NOW + 30 * 86_400_000),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
});
const fixtureVps = link(vps, "Fixture VPS");
const macMini = link(mini, "Mac mini");
const homeNas = link(nas, "Home NAS");

const grant = (patch: Partial<HistoryMirrorGrant> = {}): HistoryMirrorGrant => ({
  sessionId: peer,
  label: "Fixture VPS",
  allowMirrorSync: false,
  allowOfflineMirrorRead: false,
  excludedProjectIds: [],
  offlineRetentionDays: 7,
  mirrorEnvironmentId: null,
  revision: 0,
  updatedAt: null,
  ...patch,
});

const subscription = (
  sourceEnvironmentId: string,
  patch: Partial<HistoryMirrorSubscription> = {},
): HistoryMirrorSubscription => ({
  sourceEnvironmentId: EnvironmentId.make(sourceEnvironmentId),
  enabled: false,
  maxBytes: 2 * 1024 * 1024 * 1024,
  pollIntervalSeconds: 240,
  lastSyncedAt: null,
  lastAttemptAt: null,
  lastError: null,
  syncState: "idle",
  grantRevision: 0,
  leaseExpiresAt: null,
  evictedThreadCount: 0,
  storedBytes: 0,
  threadCount: 0,
  ...patch,
});

const route = (
  source: EnvironmentId,
  mirror: EnvironmentId,
  patch: Partial<HistoryMirrorRoute> = {},
): HistoryMirrorRoute => ({
  sourceEnvironmentId: source,
  mirrorEnvironmentId: mirror,
  enabled: true,
  ticketExpiresAt: null,
  updatedAt: isoAt(-3600),
  ...patch,
});

/** Starts each test from the same server: it supports mirrors, grants every scope, and is quiet. */
async function open(
  links: readonly PeerLinkSummary[],
  initial: {
    readonly grants?: readonly HistoryMirrorGrant[];
    readonly subscriptions?: readonly HistoryMirrorSubscription[];
    readonly routes?: readonly HistoryMirrorRoute[];
    readonly supported?: boolean;
    readonly deniedScopes?: readonly string[];
  } = {},
) {
  fixture.supported = initial.supported ?? true;
  fixture.deniedScopes = [...(initial.deniedScopes ?? [])];
  fixture.queried = [];
  fixture.calls = [];
  fixture.failure = null;
  fixture.confirmations = [];
  fixture.confirmAnswer = true;
  const atoms = AtomRegistry.make();
  fixture.registry = atoms;
  setGrants(initial.grants ?? []);
  setSubscriptions(initial.subscriptions ?? []);
  setRoutes(initial.routes ?? []);
  const screen = await render(
    <RegistryContext.Provider value={atoms}>
      <HistoryMirrorSettings environmentId={laptop} links={links} />
    </RegistryContext.Provider>,
  );
  return {
    screen,
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      atoms.dispose();
    },
  };
}

const inputs = (name: string) =>
  fixture.calls.filter((call) => call.name === name).map((call) => call.input);

it("renders nothing, and reads nothing, on a server that does not advertise history mirrors", async () => {
  await using view = await open([fixtureVps, macMini], { grants: [grant()], supported: false });
  const { screen } = view;
  expect(screen.getByText("Inbound history mirror access").query()).toBeNull();
  expect(screen.getByText("History mirrors on this server").query()).toBeNull();
  expect(screen.getByText("Offline mirror routes").query()).toBeNull();
  expect(fixture.queried).toEqual([]);
});

it("renders nothing without the scopes that read access, mirrors and routes", async () => {
  await using view = await open([fixtureVps, macMini], {
    grants: [grant()],
    deniedScopes: [AuthAccessReadScope, AuthOrchestrationReadScope],
  });
  const { screen } = view;
  expect(screen.getByText("Inbound history mirror access").query()).toBeNull();
  expect(screen.getByText("History mirrors on this server").query()).toBeNull();
  expect(screen.getByText("Offline mirror routes").query()).toBeNull();
  expect(fixture.queried).toEqual([]);
});

it("starts every inbound permission off and saves each change with the revision it read", async () => {
  await using view = await open([fixtureVps], {
    grants: [grant({ excludedProjectIds: [ProjectId.make("older")] })],
  });
  const { screen } = view;
  const sync = screen.getByRole("switch", { name: "Allow mirror sync for Fixture VPS" });
  const read = screen.getByRole("switch", { name: "Allow offline mirror read for Fixture VPS" });
  await expect.element(sync).not.toBeChecked();
  await expect.element(read).not.toBeChecked();
  await expect
    .element(screen.getByRole("spinbutton", { name: "Offline retention (days) for Fixture VPS" }))
    .toHaveValue(7);

  await sync.click();
  await expect.element(sync).toBeChecked();
  await read.click();
  await expect.element(read).toBeChecked();
  await userEvent.fill(
    screen.getByRole("spinbutton", { name: "Offline retention (days) for Fixture VPS" }),
    "14",
  );
  await userEvent.keyboard("{Enter}");
  await expect
    .element(screen.getByRole("spinbutton", { name: "Offline retention (days) for Fixture VPS" }))
    .toHaveValue(14);
  await screen.getByText("Excluded projects (1)").click();
  await screen.getByRole("checkbox", { name: "Private project" }).click();
  await expect.element(screen.getByRole("checkbox", { name: "Private project" })).toBeChecked();
  expect(screen.getByText("VPS project").query()).toBeNull();
  await sync.click();
  await expect.element(sync).not.toBeChecked();

  const kept = { sessionId: peer };
  expect(inputs("setGrant")).toEqual([
    {
      ...kept,
      expectedRevision: 0,
      allowMirrorSync: true,
      allowOfflineMirrorRead: false,
      excludedProjectIds: ["older"],
      offlineRetentionDays: 7,
    },
    {
      ...kept,
      expectedRevision: 1,
      allowMirrorSync: true,
      allowOfflineMirrorRead: true,
      excludedProjectIds: ["older"],
      offlineRetentionDays: 7,
    },
    {
      ...kept,
      expectedRevision: 2,
      allowMirrorSync: true,
      allowOfflineMirrorRead: true,
      excludedProjectIds: ["older"],
      offlineRetentionDays: 14,
    },
    {
      ...kept,
      expectedRevision: 3,
      allowMirrorSync: true,
      allowOfflineMirrorRead: true,
      excludedProjectIds: ["older", "private"],
      offlineRetentionDays: 14,
    },
    {
      ...kept,
      expectedRevision: 4,
      allowMirrorSync: false,
      allowOfflineMirrorRead: true,
      excludedProjectIds: ["older", "private"],
      offlineRetentionDays: 14,
    },
  ]);
});

it("saves offline retention only for a whole number of days from 1 to 30", async () => {
  await using view = await open([fixtureVps], { grants: [grant()] });
  const { screen } = view;
  const days = screen.getByRole("spinbutton", { name: "Offline retention (days) for Fixture VPS" });
  for (const typed of ["0", "31", "2.5", ""]) {
    await userEvent.fill(days, typed);
    await userEvent.keyboard("{Enter}");
    await expect.element(days).toHaveAttribute("aria-invalid", "true");
  }
  // Leaving the field with a bad value saves nothing either.
  await userEvent.tab();
  expect(fixture.calls).toEqual([]);
  await userEvent.fill(days, "30");
  await expect.element(days).toHaveAttribute("aria-invalid", "false");
  await userEvent.tab();
  await expect.element(days).toHaveValue(30);
  expect(inputs("setGrant")).toEqual([
    {
      sessionId: peer,
      expectedRevision: 0,
      allowMirrorSync: false,
      allowOfflineMirrorRead: false,
      excludedProjectIds: [],
      offlineRetentionDays: 30,
    },
  ]);
});

it("shows a stale-revision failure and the grant as it now stands", async () => {
  await using view = await open([fixtureVps], { grants: [grant()] });
  const { screen } = view;
  fixture.failure = new HistoryMirrorError({ reason: "conflict" });
  const sync = screen.getByRole("switch", { name: "Allow mirror sync for Fixture VPS" });
  await sync.click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("The setting changed since it was read. Reload and try again.");
  await expect.element(sync).not.toBeChecked();
  // The next try starts clean and is accepted.
  await sync.click();
  await expect.element(sync).toBeChecked();
  expect(screen.getByRole("alert").query()).toBeNull();
});

it("disables every control when this client cannot write", async () => {
  await using view = await open([fixtureVps, macMini], {
    grants: [grant()],
    subscriptions: [
      subscription(vps, {
        enabled: true,
        syncState: "fresh",
        lastSyncedAt: isoAt(-60),
        threadCount: 3,
      }),
    ],
    routes: [route(vps, mini)],
  });
  const { screen } = view;
  registry().set(fixture.writableAtom as Atom.Writable<boolean>, false);
  await expect
    .element(screen.getByRole("switch", { name: "Allow mirror sync for Fixture VPS" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("spinbutton", { name: "Offline retention (days) for Fixture VPS" }))
    .toBeDisabled();
  await expect.element(screen.getByRole("switch", { name: "Mirror Fixture VPS" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Purge mirror" })).toBeDisabled();
  await expect
    .element(screen.getByRole("switch", { name: "Use Mac mini when Fixture VPS is offline" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Remove the route for Fixture VPS" }))
    .toBeDisabled();
});

it("says so when no paired machine has linked here", async () => {
  await using view = await open([], { grants: [] });
  await expect
    .element(view.screen.getByText("No paired machines are linked to this environment yet."))
    .toBeVisible();
});

it("turns a mirror on, syncs it now, and purges it after confirmation", async () => {
  await using view = await open([fixtureVps, macMini], {
    subscriptions: [
      subscription(vps, {
        enabled: true,
        syncState: "fresh",
        lastSyncedAt: isoAt(-120),
        threadCount: 9,
        storedBytes: 3 * 1024 * 1024,
      }),
    ],
  });
  const { screen } = view;
  const vpsRow = screen.getByRole("group", { name: "Fixture VPS", exact: true });
  const miniRow = screen.getByRole("group", { name: "Mac mini", exact: true });

  // A linked environment with no subscription reads as idle and offers nothing to sync.
  await expect.element(miniRow.getByText("Idle", { exact: true })).toBeVisible();
  await expect.element(miniRow.getByRole("switch", { name: "Mirror Mac mini" })).not.toBeChecked();
  expect(miniRow.getByRole("button", { name: "Sync now" }).query()).toBeNull();
  await miniRow.getByRole("switch", { name: "Mirror Mac mini" }).click();
  await expect.element(miniRow.getByRole("switch", { name: "Mirror Mac mini" })).toBeChecked();
  await expect.element(miniRow.getByText("Waiting for the first sync.")).toBeVisible();

  await expect.element(vpsRow.getByText("Last synced 2m ago")).toBeVisible();
  await vpsRow.getByRole("button", { name: "Sync now" }).click();
  await expect.element(vpsRow.getByText("Last synced just now")).toBeVisible();
  await expect.element(vpsRow.getByText("14 threads copied (3.00 MB)")).toBeVisible();

  // Declining the confirmation deletes nothing.
  fixture.confirmAnswer = false;
  await vpsRow.getByRole("button", { name: "Purge mirror" }).click();
  expect(fixture.confirmations).toHaveLength(1);
  expect(fixture.confirmations[0]).toContain("Fixture VPS");
  expect(inputs("purgeMirror")).toEqual([]);
  await expect.element(vpsRow.getByText("Last synced just now")).toBeVisible();

  fixture.confirmAnswer = true;
  await vpsRow.getByRole("button", { name: "Purge mirror" }).click();
  await expect.element(vpsRow.getByText("Last synced just now")).not.toBeInTheDocument();
  await expect.element(vpsRow.getByText("Idle", { exact: true })).toBeVisible();
  // With the copy gone and the mirror still on, there is nothing to purge.
  await expect.element(vpsRow.getByRole("button", { name: "Purge mirror" })).toBeDisabled();

  await vpsRow.getByRole("switch", { name: "Mirror Fixture VPS" }).click();
  await expect
    .element(vpsRow.getByRole("switch", { name: "Mirror Fixture VPS" }))
    .not.toBeChecked();

  expect(inputs("setSubscription")).toEqual([
    { sourceEnvironmentId: mini, enabled: true },
    { sourceEnvironmentId: vps, enabled: false },
  ]);
  expect(inputs("syncNow")).toEqual([{ sourceEnvironmentId: vps }]);
  expect(inputs("purgeMirror")).toEqual([{ sourceEnvironmentId: vps }]);
});

it("shows each mirror's state, how old its copy is, its offline lease and any evictions", async () => {
  const day = 86_400;
  await using view = await open(
    [
      fixtureVps,
      macMini,
      homeNas,
      link(EnvironmentId.make("edge"), "Edge box"),
      link(EnvironmentId.make("lab"), "Lab box"),
      link(EnvironmentId.make("off"), "Spare box"),
    ],
    {
      subscriptions: [
        subscription(vps, {
          enabled: true,
          syncState: "fresh",
          lastSyncedAt: isoAt(-60),
          leaseExpiresAt: isoAt(6 * day + 12 * 3600),
          threadCount: 12,
          storedBytes: 3 * 1024 * 1024,
        }),
        // Fresh as the last sync ended, but not refreshed within two poll intervals.
        subscription(mini, {
          enabled: true,
          syncState: "fresh",
          lastSyncedAt: isoAt(-20 * 60),
          evictedThreadCount: 3,
          threadCount: 40,
          storedBytes: 900 * 1024,
        }),
        subscription(nas, {
          enabled: true,
          syncState: "offline_source",
          lastSyncedAt: isoAt(-3 * 3600),
          lastError: "connect ECONNREFUSED",
          leaseExpiresAt: isoAt(2 * 3600),
        }),
        subscription(EnvironmentId.make("edge"), {
          enabled: true,
          syncState: "error",
          lastSyncedAt: isoAt(-10 * 60),
          lastError: "Sync response was too large.",
        }),
        subscription(EnvironmentId.make("lab"), {
          enabled: true,
          syncState: "offline_source",
          lastSyncedAt: isoAt(-9 * day),
          leaseExpiresAt: isoAt(-3600),
        }),
        subscription(EnvironmentId.make("off"), {
          enabled: false,
          syncState: "fresh",
          lastSyncedAt: isoAt(-60),
          evictedThreadCount: 8,
        }),
      ],
    },
  );
  const { screen } = view;
  const row = (name: string) => screen.getByRole("group", { name, exact: true });

  const fresh = row("Fixture VPS");
  await expect.element(fresh.getByText("Fresh", { exact: true })).toBeVisible();
  await expect.element(fresh.getByText("Last synced 1m ago")).toBeVisible();
  await expect.element(fresh.getByText("Offline lease: Expires in 6d 12h")).toBeVisible();
  await expect.element(fresh.getByText("12 threads copied (3.00 MB)")).toBeVisible();
  expect(fresh.getByText(/evicted/).query()).toBeNull();

  const stale = row("Mac mini");
  await expect.element(stale.getByText("Stale", { exact: true })).toBeVisible();
  await expect.element(stale.getByText("Last synced 20m ago")).toBeVisible();
  await expect.element(stale.getByText(/Not refreshed within two sync intervals/)).toBeVisible();
  await expect
    .element(stale.getByText("3 threads evicted to stay within the storage limit"))
    .toBeVisible();

  const offline = row("Home NAS");
  await expect.element(offline.getByText("Source offline", { exact: true })).toBeVisible();
  await expect.element(offline.getByText("Last synced 3h ago")).toBeVisible();
  await expect.element(offline.getByText("Offline lease: Expires in 2h")).toBeVisible();
  await expect.element(offline.getByText("connect ECONNREFUSED")).toBeVisible();
  await expect
    .element(offline.getByText("The source cannot be reached. Reads use the last copy."))
    .toBeVisible();

  const partial = row("Edge box");
  await expect.element(partial.getByText("Partial", { exact: true })).toBeVisible();
  await expect.element(partial.getByText("Sync response was too large.")).toBeVisible();

  const lapsed = row("Lab box");
  await expect.element(lapsed.getByText("Offline lease: Expired")).toBeVisible();

  // A mirror that is off reads idle whatever it last said, and cannot sync, but a copy left
  // behind can still be deleted.
  const off = row("Spare box");
  await expect.element(off.getByText("Idle", { exact: true })).toBeVisible();
  await expect.element(off.getByRole("switch", { name: "Mirror Spare box" })).not.toBeChecked();
  expect(off.getByText(/evicted/).query()).toBeNull();
  expect(off.getByText(/Last synced/).query()).toBeNull();
  expect(off.getByRole("button", { name: "Sync now" }).query()).toBeNull();
  await expect.element(off.getByRole("button", { name: "Purge mirror" })).toBeEnabled();
});

it("shows a failed mirror change and asks the server again", async () => {
  await using view = await open([fixtureVps], {
    subscriptions: [
      subscription(vps, { enabled: true, syncState: "fresh", lastSyncedAt: isoAt(-30) }),
    ],
  });
  const { screen } = view;
  fixture.failure = new HistoryMirrorError({ reason: "unavailable" });
  await screen.getByRole("button", { name: "Sync now" }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("History mirror storage is unavailable.");
  await screen.getByRole("button", { name: "Sync now" }).click();
  await expect.element(screen.getByText("Last synced just now")).toBeVisible();
  expect(screen.getByRole("alert").query()).toBeNull();
});

it("routes a source to a different linked mirror, then turns the route off and removes it", async () => {
  await using view = await open([fixtureVps, macMini, homeNas]);
  const { screen } = view;
  const source = screen.getByRole("combobox", { name: "Source environment" });
  const mirror = screen.getByRole("combobox", { name: "Mirror environment" });
  const add = screen.getByRole("button", { name: "Add route" });
  await expect.element(add).toBeDisabled();

  await userEvent.selectOptions(source, vps);
  // The source cannot mirror itself.
  expect(
    Array.from(mirror.element().querySelectorAll("option")).map((option) => option.textContent),
  ).toEqual(["Choose a mirror…", "Mac mini", "Home NAS"]);
  await expect.element(add).toBeDisabled();
  await userEvent.selectOptions(mirror, mini);
  await expect.element(add).toBeEnabled();
  await add.click();

  const saved = screen.getByRole("group", { name: "Fixture VPS → Mac mini", exact: true });
  await expect.element(saved).toBeVisible();
  await expect
    .element(
      saved.getByText(
        "No reader ticket yet. This machine fetches one while the source is reachable.",
      ),
    )
    .toBeVisible();
  const toggle = saved.getByRole("switch", { name: "Use Mac mini when Fixture VPS is offline" });
  await expect.element(toggle).toBeChecked();
  // A routed source is not offered again until its route is removed.
  expect(
    Array.from(
      screen
        .getByRole("combobox", { name: "Source environment" })
        .element()
        .querySelectorAll("option"),
    ).map((option) => option.textContent),
  ).toEqual(["Choose a source…", "Mac mini", "Home NAS"]);

  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await saved.getByRole("button", { name: "Remove the route for Fixture VPS" }).click();
  await expect.element(saved).not.toBeInTheDocument();

  expect(inputs("setRoute")).toEqual([
    { sourceEnvironmentId: vps, mirrorEnvironmentId: mini, enabled: true },
    { sourceEnvironmentId: vps, mirrorEnvironmentId: mini, enabled: false },
    { sourceEnvironmentId: vps, mirrorEnvironmentId: null, enabled: false },
  ]);
});

it("shows when a route's reader ticket expires and keeps a route whose environments are gone", async () => {
  await using view = await open([fixtureVps], {
    routes: [
      route(nas, mini, { ticketExpiresAt: isoAt(2 * 86_400 + 3600) }),
      route(vps, EnvironmentId.make("retired"), { enabled: false }),
    ],
  });
  const { screen } = view;
  await expect
    .element(
      screen
        .getByRole("group", { name: "nas → mini", exact: true })
        .getByText("Reader ticket: Expires in 2d 1h"),
    )
    .toBeVisible();
  // A route to an environment this server no longer links still shows, named by its id.
  const retired = screen.getByRole("group", { name: "Fixture VPS → retired", exact: true });
  await expect
    .element(retired.getByRole("switch", { name: "Use retired when Fixture VPS is offline" }))
    .not.toBeChecked();
  // One link cannot be both source and mirror, so there is nothing to add.
  expect(screen.getByRole("combobox", { name: "Source environment" }).query()).toBeNull();
});

it("hides routes and mirrors while there is nothing to choose between", async () => {
  await using view = await open([fixtureVps]);
  const { screen } = view;
  await expect.element(screen.getByText("Inbound history mirror access")).toBeVisible();
  await expect.element(screen.getByText("History mirrors on this server")).toBeVisible();
  expect(screen.getByText("Offline mirror routes").query()).toBeNull();
});

it("hides the mirror list when this environment has linked to nothing", async () => {
  await using view = await open([]);
  const { screen } = view;
  await expect.element(screen.getByText("Inbound history mirror access")).toBeVisible();
  expect(screen.getByText("History mirrors on this server").query()).toBeNull();
  expect(screen.getByText("Offline mirror routes").query()).toBeNull();
});

it("says why a publish policy change was not saved", async () => {
  const policy: WorktreePublishPolicySnapshot = {
    autoPublishEnabled: true,
    settingsRevision: 3,
    policies: [],
    activeFences: [],
  };
  const getPolicy = vi.spyOn(worktreePublishApi, "getPolicy").mockResolvedValue(policy);
  const updatePolicy = vi
    .spyOn(worktreePublishApi, "updatePolicy")
    .mockRejectedValueOnce(new Error("The policy changed on another device."))
    .mockResolvedValueOnce({ ...policy, autoPublishEnabled: false });
  onTestFinished(() => {
    getPolicy.mockRestore();
    updatePolicy.mockRestore();
  });
  await using screen = await render(<WorktreePublishSettings environmentId={laptop} />);
  const automatic = screen.getByRole("switch", { name: "Allow automatic worktree publishing" });
  await userEvent.click(automatic);
  // The current policy is read again, and the reason stays next to it.
  await vi.waitFor(() => expect(getPolicy).toHaveBeenCalledTimes(2));
  await expect.element(automatic).toBeEnabled();
  await expect.element(automatic).toBeChecked();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("The policy changed on another device.");

  await userEvent.click(automatic);
  await expect.element(automatic).not.toBeChecked();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});
