/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { environmentCatalog } from "~/connection/catalog";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  refreshFakeServerConfig,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const desktopViewport = async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
};

// Its own file: the app's server config subscription outlives a test, and it must offer usage limits.
it("Enter in a queued-message edit saves /usage-limits as its text", async () => {
  await using _viewport = await desktopViewport();
  const history = threadWithHistory("limits-edit", 2);
  const queued = { ...history.runs[1]!, status: "queued" as const, completedAt: null };
  const thread = { ...history, runs: [history.runs[0]!, queued] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [
      {
        ...CODEX_PROVIDER,
        slashCommands: [{ name: "usage-limits" }],
        usageLimits: {
          checkedAt: "2026-03-17T19:12:28.000Z",
          windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 40 }],
        },
      },
    ],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByRole("button", { name: "Update queued message" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}/usage-limits");
  const suggestion = page.getByRole("option", { name: /^\/usage-limits/ });
  await expect.element(suggestion).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(suggestion).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", runId: queued.id, text: "/usage-limits" }),
    ),
  );
});

it("/usage-limits asks the computer that holds an unconfirmed reset", async () => {
  await using _viewport = await desktopViewport();
  const email = "one@example.com";
  const codex = (resetCredits: ServerProviderResetCredits) => ({
    ...CODEX_PROVIDER,
    auth: { status: "authenticated", email },
    slashCommands: [{ name: "usage-limits" }],
    usageLimits: {
      checkedAt: "2026-03-17T19:12:28.000Z",
      windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
      resetCredits,
    },
  });
  const environmentId = EnvironmentId.make("environment-second");
  const label = "Mini";
  const used: unknown[] = [];
  const thread = threadWithHistory("limits-reset", 1);
  using _environment = installFakeEnvironment([thread], {
    providers: [codex({ availableCount: 2 })],
    secondary: {
      environmentId,
      label,
      threads: [],
      providers: [
        codex({
          availableCount: 1,
          nextCreditId: "credit-1",
          unconfirmed: { email },
          options: [
            {
              creditId: "credit-1",
              label: "Full reset (not confirmed)",
              description: "Asks Codex about the one you already started.",
              availableCount: 1,
            },
          ],
        }),
      ],
      client: {
        [WS_METHODS.providerConsumeResetCredit]: (input: unknown) =>
          Effect.sync(() => {
            used.push(input);
            return { outcome: "reset" };
          }),
      },
    },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The app keeps its connection from the test before this one.
  await refreshFakeServerConfig();
  const connection = { environmentId, connectionId: "fixture-second", label };
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- The browser fixture uses the mounted app's Atom registry.
  await Effect.runPromise(
    environmentCatalog.register.run(
      appAtomRegistry,
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget(connection),
        profile: new BearerConnectionProfile({
          ...connection,
          httpBaseUrl: window.location.origin,
          wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
        }),
        credential: new BearerConnectionCredential({ token: "synthetic-browser-fixture" }),
      }),
    ),
  );

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("/usage-limits");
  const suggestion = page.getByRole("option", { name: /^\/usage-limits/ });
  await expect.element(suggestion).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(suggestion).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText(/Full reset \(not confirmed\)/)).toBeVisible();
  await page.getByRole("button", { name: "Use", exact: true }).click();
  await page.getByRole("button", { name: "Use credit" }).click();
  await vi.waitFor(() => expect(used).toEqual([{ instanceId: "codex", creditId: "credit-1" }]));
});
