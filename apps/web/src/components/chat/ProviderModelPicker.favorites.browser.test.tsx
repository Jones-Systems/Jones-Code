/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { act, render as renderTest, type Screen } from "../../../test/render";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ClientSettings } from "@t3tools/contracts/settings";

import { expect, it, vi } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { TooltipProvider } from "../ui/tooltip";
import { ProviderModelPicker } from "./ProviderModelPicker";

let favorites: ClientSettings["favorites"] = [];

vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  useEnvironmentModelPreferences: () => ({ favorites }),
  useToggleEnvironmentModelFavorite: () => vi.fn(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => vi.fn(),
}));
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: () => [],
}));
vi.mock("../../state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/server")>()),
  primaryServerKeybindingsAtom: {},
}));
vi.mock("./ChatGptSharingControl", () => ({ ChatGptSharingControl: () => null }));

let container: HTMLDivElement;
let root: Screen;

async function setupTest(): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      await act(async () => screen?.unmount());
    } finally {
      try {
        await screen?.[Symbol.asyncDispose]();
      } finally {
        ownedContainer?.remove();
        vi.unstubAllGlobals();
      }
    }
  }
  try {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    favorites = [];
    ownedContainer = container = document.createElement("div");
    document.body.appendChild(container);
    root = await renderTest(null, { container: container, router: false });
    initialized = true;

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

it.each([
  {
    name: "new chat without favorites",
    saved: false,
    locked: false,
    unavailable: false,
    setup: false,
  },
  {
    name: "existing chat with favorites",
    saved: true,
    locked: false,
    unavailable: false,
    setup: false,
  },
  { name: "locked conversation", saved: true, locked: true, unavailable: false, setup: false },
  {
    name: "unavailable selected model",
    saved: true,
    locked: false,
    unavailable: true,
    setup: false,
  },
  { name: "provider needing setup", saved: true, locked: false, unavailable: false, setup: true },
])("opens Favorites on every opening for $name", async ({ saved, locked, unavailable, setup }) => {
  await using _fixture = await setupTest();
  const instanceId = ProviderInstanceId.make("opencode");
  const provider: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("opencode"),
    enabled: true,
    installed: true,
    version: null,
    status: unavailable || setup ? "error" : "ready",
    auth: { status: setup ? "unauthenticated" : "authenticated" },
    ...(setup ? { setup: { canAuthenticate: true, canInstall: false } } : {}),
    checkedAt: "2026-10-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  favorites = saved ? [{ provider: instanceId, model: "test-model" }] : [];
  const entries = deriveProviderInstanceEntries([provider]);
  const onInstanceModelChange = vi.fn();
  const render = async (open: boolean) => {
    await act(
      async () =>
        await root.rerender(
          <TooltipProvider>
            <ProviderModelPicker
              environmentId={EnvironmentId.make("test-environment")}
              open={open}
              activeInstanceId={instanceId}
              model="test-model"
              lockedProvider={locked ? provider.driver : null}
              instanceEntries={entries}
              modelOptionsByInstance={
                new Map([
                  [
                    instanceId,
                    [{ slug: "test-model", name: "Test model", isUnavailable: unavailable }],
                  ],
                ])
              }
              onInstanceModelChange={onInstanceModelChange}
              {...(setup ? { onOpenProviderSetup: vi.fn() } : {})}
            />
          </TooltipProvider>,
        ),
    );
  };
  const favoritesButton = () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Favorites"]');
  const providerButton = () =>
    document.querySelector<HTMLButtonElement>('[data-model-picker-provider="opencode"] button');

  await render(true);
  expect(favoritesButton()?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => providerButton()!.click());
  expect(providerButton()?.getAttribute("aria-pressed")).toBe("true");
  await render(false);
  await render(true);
  expect(favoritesButton()?.getAttribute("aria-pressed")).toBe("true");
  expect(onInstanceModelChange).not.toHaveBeenCalled();
});
