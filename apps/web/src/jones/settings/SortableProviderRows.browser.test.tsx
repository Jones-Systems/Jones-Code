/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { page, userEvent } from "vite-plus/test/browser";
import { act, render as renderTest, type Screen } from "../../../test/render";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  defaultInstanceIdForDriver,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import {
  AuthSettingsWriteScope,
  authScopeRequiredResponse,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { AddProviderInstanceDialog } from "./AddProviderInstanceWizard";
import { SortableProviderRows } from "./SortableProviderRows";
import { AppRouteModal } from "~/components/AppRouteModal";
import { AddCodexAccountDialog } from "~/components/settings/AddCodexAccountDialog";
import { ScrollArea } from "~/components/ui/scroll-area";

const state = vi.hoisted(() => ({
  instances: {} as Readonly<Record<string, ProviderInstanceConfig>>,
  /** The server's own list, which may be newer than the one on screen. */
  saved: {} as Readonly<Record<string, ProviderInstanceConfig>>,
  canManage: true,
  persist: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("~/hooks/useSettings", async (original) => ({
  ...(await original<typeof import("~/hooks/useSettings")>()),
  useEnvironmentSettings: () => ({ providerInstances: state.instances }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  useEnvironmentScope: () => state.canManage,
  readEnvironmentScope: () => state.canManage,
}));
vi.mock("~/state/use-atom-command", async (original) => ({
  ...(await original<typeof import("~/state/use-atom-command")>()),
  useAtomCommand: () => state.persist,
}));
vi.mock("~/state/query", async (original) => ({
  ...(await original<typeof import("~/state/query")>()),
  useEnvironmentQuery: (() => ({
    data: { agents: [] },
    isPending: false,
    error: null,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock("~/components/ui/toast", async (original) => ({
  ...(await original<typeof import("~/components/ui/toast")>()),
  toastManager: { add: state.toast },
}));

type Save = { readonly input: { readonly patch: ServerSettingsPatch } };
async function saveOnServer({ input }: Save) {
  const next = applyServerSettingsPatch(
    { ...DEFAULT_SERVER_SETTINGS, providerInstances: state.saved },
    input.patch,
  );
  state.saved = next.providerInstances;
  return AsyncResult.success(next);
}
/** A server from before the order-only change drops the key it does not know. */
const saveOnOlderServer = ({ input: { patch } }: Save) => {
  const { setProviderInstanceOrder: _unknown, ...known } = patch;
  return saveOnServer({ input: { patch: known } });
};

const driver = ProviderDriverKind.make("codex");
const defaultId = defaultInstanceIdForDriver(driver);
let root: Screen;
let container: HTMLDivElement;
let selected: string;
async function setupTest(modal = false): Promise<AsyncDisposable> {
  let initialized = false;
  let ownedContainer: HTMLDivElement | undefined;
  async function cleanup() {
    const screen = initialized ? root : undefined;
    try {
      // A failed assertion must still retire a document-owned keyboard sensor before unmount.
      if (document.querySelector('[aria-label^="Reorder "][aria-pressed="true"]')) {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }),
        );
      }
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
    state.instances = {
      [defaultId]: { driver, displayName: "Default" },
      malcolm: { driver, displayName: "Malcolm" },
      jace: { driver, displayName: "Jace" },
      wallace: { driver, displayName: "Wallace" },
      claude: { driver: ProviderDriverKind.make("claudeAgent"), displayName: "Claude" },
    };
    state.canManage = true;
    state.saved = state.instances;
    state.persist.mockReset().mockImplementation(saveOnServer);
    state.toast.mockReset();
    selected = "";
    ownedContainer = container = document.createElement("div");
    container.style.width = "272px";
    document.body.append(container);
    root = await renderTest(null, {
      container: container,
      router: modal ? "/settings/providers" : false,
    });
    initialized = true;

    return { [Symbol.asyncDispose]: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function render(readOnly = false, environment = "test", modal = false) {
  const rows = Object.entries(state.instances).map(([id, instance]) => ({
    instanceId: ProviderInstanceId.make(id),
    driver: instance.driver,
    explicitInstance: instance,
    isDefault: id === defaultId,
  }));
  const list = (
    <SortableProviderRows
      environmentId={EnvironmentId.make(environment)}
      rows={rows}
      readOnly={readOnly}
      renderRow={(row) => (
        <div style={{ height: 72, paddingLeft: 16 }}>
          <button
            onClick={() => {
              selected = row.instanceId;
            }}
            data-provider={row.instanceId}
          >
            {row.explicitInstance.displayName}
          </button>
          <input type="checkbox" aria-label={`Enable ${row.instanceId}`} />
        </div>
      )}
    />
  );
  await root.rerender(
    modal ? (
      <AppRouteModal label="Settings">
        <ScrollArea className="h-80">{list}</ScrollArea>
      </AppRouteModal>
    ) : (
      list
    ),
  );
}
const order = () =>
  [...container.querySelectorAll("[data-provider]")].map((node) =>
    node.getAttribute("data-provider"),
  );
const grip = () => container.querySelector<HTMLButtonElement>('[aria-label="Reorder Malcolm"]')!;
async function moveMalcolm() {
  grip().focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "was moved over droppable area jace.",
    ),
  );
  await userEvent.keyboard(" ");
}

it("reorders with the keyboard while keeping default and other types pinned", async () => {
  await using _fixture = await setupTest();
  await render();
  expect(container.querySelector('[aria-label="Reorder Default"]')).toBeNull();
  expect(container.querySelector('[aria-label="Reorder Claude"]')).toBeNull();
  await moveMalcolm();
  expect(state.persist).toHaveBeenCalledTimes(1);
  expect(state.persist.mock.calls[0]![0].input.patch).toEqual({
    setProviderInstanceOrder: ["jace", "malcolm", "wallace"],
  });
  expect(order()).toEqual([defaultId, "jace", "malcolm", "wallace", "claude"]);
  state.instances = { ...state.instances };
  await render();
  expect(order()).toEqual([defaultId, "malcolm", "jace", "wallace", "claude"]);
});

it("keeps an account that was added elsewhere while the list was on screen", async () => {
  await using _fixture = await setupTest();
  await render();
  state.saved = { ...state.saved, added: { driver, displayName: "Added elsewhere" } };

  await moveMalcolm();

  await vi.waitFor(() =>
    expect(Object.keys(state.saved)).toEqual([
      defaultId,
      "jace",
      "malcolm",
      "wallace",
      "claude",
      "added",
    ]),
  );
});

it.each(["drops the order", "asks for the settings permission"])(
  "saves the whole list on an older server that %s",
  async (answer) => {
    await using _fixture = await setupTest();
    state.persist.mockImplementation(saveOnOlderServer);
    if (answer === "asks for the settings permission") {
      state.persist.mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(
            new EnvironmentAuthorizationError({
              message: "Missing settings:write.",
              ...authScopeRequiredResponse(AuthSettingsWriteScope),
            }),
          ),
        ),
      );
    }
    await render();

    await moveMalcolm();

    await vi.waitFor(() =>
      expect(Object.keys(state.saved)).toEqual([defaultId, "jace", "malcolm", "wallace", "claude"]),
    );
    expect(state.persist).toHaveBeenCalledTimes(2);
    expect(state.toast).not.toHaveBeenCalled();
    expect(order()[1]).toBe("jace");
  },
);

it("reorders and cancels inside the actual Settings modal without closing it", async () => {
  await using _fixture = await setupTest(true);
  await render(false, "test", true);
  const modal = () => document.querySelector('[role="dialog"][aria-label="Settings"]');
  const modalGrip = () =>
    modal()!.querySelector<HTMLButtonElement>('[aria-label="Reorder Malcolm"]')!;
  modalGrip().focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "was moved over droppable area jace.",
    ),
  );
  await userEvent.keyboard("{Escape}");
  expect(modal()).not.toBeNull();
  expect(modalGrip().hasAttribute("aria-pressed")).toBe(false);
  expect(state.persist).not.toHaveBeenCalled();
  modalGrip().focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "was moved over droppable area jace.",
    ),
  );
  await userEvent.keyboard(" ");
  expect(state.persist).toHaveBeenCalledTimes(1);
  expect(state.persist.mock.calls[0]![0].input.patch).toEqual({
    setProviderInstanceOrder: ["jace", "malcolm", "wallace"],
  });
  expect(modal()).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(modal()).toBeNull());
});

it("keeps selection and enablement independent and cancels a keyboard drag", async () => {
  await using _fixture = await setupTest();
  await render();
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-provider="malcolm"]')!.click(),
  );
  expect(selected).toBe("malcolm");
  const checkbox = container.querySelector<HTMLInputElement>('[aria-label="Enable malcolm"]')!;
  await act(async () => checkbox.click());
  expect(checkbox.checked).toBe(true);
  grip().focus();
  await userEvent.keyboard(" ");
  await userEvent.keyboard("{ArrowDown}");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "was moved over droppable area jace.",
    ),
  );
  await userEvent.keyboard("{Escape}");
  expect(state.persist).not.toHaveBeenCalled();
  expect(order()[1]).toBe("malcolm");
});

it("removes drag activators for read-only or unauthorized sessions", async () => {
  await using _fixture = await setupTest();
  await render(true);
  expect(container.querySelector('[aria-label^="Reorder"]')).toBeNull();
  state.canManage = false;
  await render();
  expect(container.querySelector('[aria-label^="Reorder"]')).toBeNull();
  expect(state.persist).not.toHaveBeenCalled();
});

it("rolls back a failed save and permits another attempt", async () => {
  await using _fixture = await setupTest();
  state.persist.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("Synthetic failure"))),
  );
  await render();
  await moveMalcolm();
  expect(order()[1]).toBe("malcolm");
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Could not reorder providers" }),
  );
  await moveMalcolm();
  expect(state.persist).toHaveBeenCalledTimes(2);
  expect(order()[1]).toBe("jace");
});

it("does not carry a pending save into a different environment", async () => {
  await using _fixture = await setupTest();
  let reject!: (error: Error) => void;
  state.persist.mockImplementationOnce(
    () =>
      new Promise((_resolve, onReject) => {
        reject = onReject;
      }),
  );
  await render();
  await moveMalcolm();
  expect(container.firstElementChild?.getAttribute("aria-busy")).toBe("true");
  await render(false, "other");
  expect(container.firstElementChild?.getAttribute("aria-busy")).toBe("false");
  expect(order()[1]).toBe("malcolm");
  await act(async () => reject(new Error("Old environment failure")));
  expect(state.toast).not.toHaveBeenCalled();
  expect(grip()).not.toBeNull();
});

it("clears an interrupted save without a toast and permits retry", async () => {
  await using _fixture = await setupTest();
  state.persist.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await render();
  await moveMalcolm();
  expect(order()[1]).toBe("malcolm");
  expect(state.toast).not.toHaveBeenCalled();
  expect(container.firstElementChild?.getAttribute("aria-busy")).toBe("false");
  await moveMalcolm();
  expect(state.persist).toHaveBeenCalledTimes(2);
});

it("adds a ChatGPT account without dropping one another device added meanwhile", async () => {
  state.canManage = true;
  // This page has not heard of the other device's account yet.
  let stored: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("claude_phone")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Added on the phone",
      },
    },
  };
  state.persist.mockReset().mockImplementation(async ({ input }) => {
    stored = applyServerSettingsPatch(stored, input.patch);
    const mutation = input.providerInstanceMutation;
    if (mutation?.operation === "create") {
      stored = {
        ...stored,
        providerInstances: {
          ...stored.providerInstances,
          [mutation.instanceId]: mutation.instance,
        },
      };
    }
    return AsyncResult.success(stored);
  });
  await using _screen = await renderTest(
    <AddCodexAccountDialog
      environmentId={EnvironmentId.make("add-chatgpt-account")}
      onClose={() => undefined}
      renderSetup={() => null}
    />,
    { router: false },
  );

  const proceed = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Continue",
  );
  await act(async () => proceed!.click());

  await vi.waitFor(() => expect(state.persist).toHaveBeenCalledOnce());
  expect(Object.values(stored.providerInstances).map((account) => account.displayName)).toEqual([
    "Added on the phone",
    "ChatGPT - Personal",
  ]);
});

it("adds a local ACP command through Show more, Set up manually, and Command in the wizard", async () => {
  state.canManage = true;
  state.instances = {};
  state.persist.mockReset().mockResolvedValue(AsyncResult.success(DEFAULT_SERVER_SETTINGS));
  const onOpenChange = vi.fn();

  await using _screen = await renderTest(
    <AddProviderInstanceDialog
      open
      environmentId={EnvironmentId.make("local-acp-env")}
      environmentLabel="Local environment"
      onOpenChange={onOpenChange}
    />,
    { router: false },
  );

  const dialog = page.getByRole("dialog", { name: "Add provider", exact: true });
  await expect.element(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "Show more", exact: true }).click();
  await dialog.getByRole("button", { name: "Set up manually", exact: true }).click();
  await page.getByRole("menuitem", { name: "Run a local command", exact: true }).click();

  await userEvent.fill(dialog.getByLabelText("Command", { exact: true }), "/usr/bin/node");
  await userEvent.tab();

  const args = ["/harness/acp-stub-agent.mjs", "--state-dir", "/scratch/tmp/je06"];
  for (const [index, value] of args.entries()) {
    await dialog.getByRole("button", { name: "Add argument", exact: true }).click();
    await userEvent.fill(dialog.getByLabelText(`Argument ${index + 1}`, { exact: true }), value);
    await userEvent.tab();
  }

  await dialog.getByRole("button", { name: "Next", exact: true }).click();
  await userEvent.fill(dialog.getByLabelText("Label", { exact: true }), "JE06 Local");
  const instanceId = (
    dialog.getByLabelText("Instance ID", { exact: true }).element() as HTMLInputElement
  ).value;
  expect(instanceId).toBe("acpRegistry_je06_local");

  await dialog.getByRole("button", { name: "Add instance", exact: true }).click();
  await vi.waitFor(() => expect(state.persist).toHaveBeenCalledOnce());
  expect(state.persist).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("local-acp-env"),
    input: {
      patch: {},
      providerInstanceMutation: {
        operation: "create",
        instanceId: ProviderInstanceId.make("acpRegistry_je06_local"),
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "JE06 Local",
          config: {
            source: "local",
            commandPath: "/usr/bin/node",
            commandArgs: args,
          },
        },
      },
    },
  });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
