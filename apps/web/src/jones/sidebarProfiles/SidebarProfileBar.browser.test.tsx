import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { TooltipProvider } from "../../components/ui/tooltip";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import "../../index.css";
import { fakeProfile, fakeProfileServer } from "./fakeProfiles.test-support";
import { SidebarProfileBar } from "./SidebarProfileBar";
import { bindSidebarProfiles, selectSidebarProfile } from "./state";

const environmentId = EnvironmentId.make("profile-icon-browser-test");
const bot = { kind: "lucide", name: "bot" } as const;
const system = { ...fakeProfile("system", "System", "n"), icon: bot };
const plain = fakeProfile("review", "Review", "r");
const future = {
  ...fakeProfile("future", "Future", "s"),
  icon: { kind: "lucide", name: "icon-from-a-future-release" } as const,
};
const name = () => page.getByRole("textbox", { name: "Profile name" });
const preview = () => page.getByRole("button", { name: "Choose profile icon" });
const circle = (label: string) => page.getByRole("button", { name: label, exact: true });
const expectGlyph = (button: ReturnType<typeof circle>, glyph: string) =>
  vi.waitFor(() => expect(button.element().querySelector(`svg.lucide-${glyph}`)).not.toBeNull());

const renderBar = async (marksKey = "{}") => {
  await page.viewport(1080, 480);
  return render(
    <AppAtomRegistryProvider>
      <TooltipProvider>
        <div className="flex h-dvh w-64 flex-col justify-end pb-12">
          <SidebarProfileBar marksKey={marksKey} />
        </div>
      </TooltipProvider>
    </AppAtomRegistryProvider>,
  );
};

function bind(supportsIcons: boolean) {
  const server = fakeProfileServer(environmentId, { profiles: [system, plain, future] });
  const client = {
    "sidebarProfiles.subscribe": server.subscribe,
    "sidebarProfiles.put": server.put,
  } as unknown as WsRpcProtocolClient;
  bindSidebarProfiles(
    [
      {
        environmentId,
        generation: 1,
        connected: true,
        capable: true,
        writable: true,
        supportsIcons,
      },
    ],
    () => client,
  );
  return {
    ...server,
    [Symbol.dispose]() {
      bindSidebarProfiles([], () => undefined);
      selectSidebarProfile(null);
      localStorage.removeItem(`jones.sidebar-profiles.snapshot.v1:${environmentId}`);
    },
  };
}

it("keeps the keyboard inside the editor flow and persists only the saved icon", async () => {
  using server = bind(true);
  await using _screen = await renderBar(JSON.stringify({ review: { input: 0, done: 1 } }));
  const currentIcon = () => server.snapshot().profiles[0]?.icon;
  const systemCircle = circle("Show System");
  await expectGlyph(systemCircle, "bot");
  await expect.element(circle("Show Review · 1 finished")).toHaveTextContent("R");
  expect(
    circle("Show Review · 1 finished").element().querySelector('[data-profile-mark="done"]'),
  ).not.toBeNull();
  await expect.element(circle("Show Future")).toHaveTextContent("F");
  await userEvent.dblClick(systemCircle);
  await expect.element(name()).toHaveFocus();
  await userEvent.fill(name(), "Systems");
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(preview()).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const search = page.getByRole("searchbox", { name: "Search Lucide icons" });
  await userEvent.fill(search, "tree-deciduous");
  const tree = page.getByRole("button", { name: "Tree Deciduous", exact: true });
  await expect.element(tree).toBeVisible();
  await userEvent.keyboard("{Tab}");
  if (document.activeElement !== tree.element()) await userEvent.keyboard("{Tab}");
  await expect.element(tree).toHaveFocus();
  await userEvent.keyboard("{Space}");
  await expect.element(tree).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Tab}{Tab}{Enter}");
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(preview()).toHaveFocus();
  await expectGlyph(preview(), "tree-deciduous");
  await expect.element(name()).toHaveValue("Systems");
  expect(currentIcon()).toEqual(bot);
  await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
  await expectGlyph(circle("Show Systems"), "tree-deciduous");
  expect(currentIcon()).toEqual({ kind: "lucide", name: "tree-deciduous" });

  await userEvent.dblClick(circle("Show Systems"));
  await expect.element(name()).toHaveFocus();
  await userEvent.click(preview());
  await userEvent.click(page.getByRole("button", { name: "Use first letter" }));
  await expect.element(preview()).toHaveFocus();
  await expect.element(preview()).toHaveTextContent("S");
  await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
  expect(currentIcon()).toEqual({ kind: "lucide", name: "tree-deciduous" });

  await userEvent.dblClick(circle("Show Systems"));
  await userEvent.click(preview());
  await userEvent.click(page.getByRole("button", { name: "Use first letter" }));
  await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));
  await expect.element(circle("Show Systems")).toHaveTextContent("S");
  expect(currentIcon()).toBeNull();
});

it("allows ordinary edits when the only writable peer cannot store an icon", async () => {
  using server = bind(false);
  await using _screen = await renderBar();
  await userEvent.click(page.getByRole("button", { name: "New profile", exact: true }));
  await expect.element(preview()).toBeDisabled();
  await expect
    .element(page.getByText("Connect to a writable environment that supports profile icons."))
    .toBeVisible();
  await userEvent.fill(name(), "Office");
  await userEvent.click(page.getByRole("button", { name: "Create", exact: true }));
  await expect.element(circle("Show Office")).toHaveTextContent("O");
  expect(
    server.snapshot().profiles.find((profile) => profile.name === "Office"),
  ).not.toHaveProperty("icon");
});
