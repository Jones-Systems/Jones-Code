// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.
import { page, userEvent } from "vite-plus/test/browser";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  fakeDriver,
  updateFakeServerConfig,
} from "../../../../test/fakeEnvironment";
import type { VisualScene } from "../kit/sdk";

const fix = "8bd40a53".repeat(5);
const previous = "ade9b123".repeat(5);
const laptop = "ea74b55f".repeat(5);
const currentBuild = { version: "0.1.18", sha: fix };
const oldBuild = { version: "0.1.17", sha: previous };
const peers = [
  {
    label: "Mac mini",
    environmentId: EnvironmentId.make("fixture-mini"),
    server: oldBuild,
    desktop: currentBuild,
    installed: fix,
  },
  {
    label: "VPS",
    environmentId: EnvironmentId.make("fixture-vps"),
    server: currentBuild,
    desktop: null,
    installed: fix,
  },
  {
    label: "Test Server",
    environmentId: EnvironmentId.make("fixture-test"),
    server: oldBuild,
    desktop: null,
    installed: previous,
  },
];

// Give each synthetic session a distinct HTTP identity while keeping all reads on the fake origin.
async function registerPeers() {
  const connect = fakeDriver.connect;
  const driver = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) => {
    const peer = peers.find((machine) => machine.environmentId === entry.target.environmentId);
    if (!peer) return connect(entry);
    return connect(entry).pipe(
      Effect.map((lease) => ({
        ...lease,
        prepared: {
          ...lease.prepared,
          httpAuthorization: { _tag: "Bearer" as const, token: peer.environmentId },
        },
        session: {
          ...lease.session,
          initialConfig: lease.session.initialConfig.pipe(
            Effect.map((config) => ({
              ...config,
              settings: { ...config.settings, deviceDisplayName: peer.label },
              environment: {
                ...config.environment,
                environmentId: peer.environmentId,
                label: peer.label,
              },
            })),
          ),
          subscribeServerConfig: () => Stream.never,
        },
      })),
    );
  });
  const cleanup = async () => {
    driver.mockRestore();
    for (const { environmentId } of peers) {
      await Effect.runPromise(environmentCatalog.remove.run(appAtomRegistry, environmentId));
    }
  };
  try {
    for (const { environmentId, label } of peers) {
      const identity = { environmentId, label, connectionId: environmentId };
      await Effect.runPromise(
        environmentCatalog.register.run(
          appAtomRegistry,
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget(identity),
            profile: new BearerConnectionProfile({
              ...identity,
              httpBaseUrl: window.location.origin,
              wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
            }),
            credential: new BearerConnectionCredential({ token: environmentId }),
          }),
        ),
      );
    }
    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

const changes = [
  "Keep the selected workspace after a restart",
  "Show the current build while checking for updates",
  "Keep draft text when switching threads",
  "Restore the sidebar filter",
  "Make long project names easier to read",
  "Show download progress on slow connections",
  "Keep keyboard focus in the search field",
  "Remember the last open file",
  "Show the reason an update paused",
  "Open links in the selected browser",
].map((title, index) => ({
  number: 342 - index,
  title,
  sha: index === 1 ? fix : (342 - index).toString(16).padStart(40, "0"),
}));

export const installChange: VisualScene = {
  id: "installChange",
  title: "Check a change on the Install page",
  async run(ctx) {
    await ctx.prepare({ width: 1280, height: 900 });

    const app = await ctx.mountApp({
      route: null,
      threads: [],
      http: async (path, fallback, query, headers) => {
        switch (path) {
          case "/api/jones-updates/machine-builds": {
            const peer = peers.find(
              (item) => headers.get("authorization") === "Bearer " + item.environmentId,
            );
            return Response.json(
              peer ?? {
                environmentId: ENVIRONMENT_ID,
                installed: laptop,
                server: { version: "0.1.16", sha: laptop },
                desktop: { version: "0.1.16", sha: laptop },
              },
            );
          }
          case "/api/jones-updates/changes":
            return Response.json({
              status: "ok",
              changes:
                query.get("ref") === "recent"
                  ? changes
                  : changes.filter((change) => query.get("ref") === "pr-" + change.number),
            });
          case "/api/jones-updates/source-relation":
            return Response.json({
              repository: "Jones-Systems/Jones-Code",
              base: query.get("base"),
              head: query.get("head"),
              relation:
                query.get("base") === laptop && query.get("head") === fix
                  ? "unknown"
                  : changes.findIndex((change) => change.sha === query.get("head")) < 2
                    ? "ahead"
                    : "behind",
              observedAt: "2026-03-17T19:12:28.000Z",
            });
          default:
            return fallback();
        }
      },
    });
    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "the workspace" });
    await updateFakeServerConfig((config) => ({
      ...config,
      settings: { ...config.settings, deviceDisplayName: "Laptop" },
    }));
    await using _peers = await registerPeers();
    await app.router.navigate({ to: "/install-status" });
    const anchor = "[data-install-status-page]";
    await ctx.waitForVisible(anchor, { label: "Install status" });
    const target = "[data-change-check] [role=status] [data-tone=warning]";
    if (ctx.side === "after") {
      await ctx.waitForVisible(page.getByText(/Open links in the selected browser/), {
        label: "ten recent merges",
      });
      await ctx.waitForVisible(
        page.getByText(
          /Missing on Test Server · Waiting for restart on Mac mini server · Can’t tell on Laptop/,
        ),
        { label: "only the exceptions on the selected merge" },
      );
      await ctx.waitForVisible(page.getByText("On all machines").first(), {
        label: "an earlier merge confirmed everywhere",
      });
      const input = page.getByRole("textbox", { name: "Check a pull request or commit" });
      await input.fill("#341");
      await userEvent.click(page.getByRole("button", { name: "Check", exact: true }));
      await ctx.waitForVisible(target, { label: "server waiting for restart" });
      await ctx.waitForVisible("[data-change-check] [role=status] [data-tone=success]", {
        label: "desktop running",
      });
    }
    const capture = async (key: string, title: string) => {
      await ctx.settle();
      await ctx.captureAnchored(key, {
        title,
        anchor,
        target,
        absentOnBaseReason: "Install status has no change lookup.",
      });
    };
    await capture("desktop", "Install status on desktop");
    if (ctx.theme === "light") {
      await ctx.prepare({ width: 390, height: 844 });
      await capture("phone", "Install status at phone width");
    }
  },
};
