import "~/index.css";

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import { useRef, useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  SettingsPageContainer,
  SettingsSearchTarget,
} from "../../components/settings/settingsLayout";
import { useRenderedSettingsPathname } from "../../components/settings/useRenderedSettingsPathname";
import { act, render } from "../../../test/render";
import {
  resolveReopenSettingsRedirect,
  SETTINGS_NAVIGATION_STORAGE_KEY,
  useRecordSettingsNavigation,
  useSettingsSidebarScrollPersistence,
} from "./settingsNavigationPersistence";

function TallSettingsPage({
  title,
  initialHeight = 2000,
}: {
  readonly title: string;
  readonly initialHeight?: number;
}) {
  const [height, setHeight] = useState(initialHeight);
  return (
    <div className="flex h-[360px] flex-col">
      <button type="button" onClick={() => setHeight(2200)}>
        Grow content
      </button>
      <SettingsPageContainer>
        <h1>{title}</h1>
        <div style={{ height }} />
        <SettingsSearchTarget id="target-row">
          <div>Target row</div>
        </SettingsSearchTarget>
        <div style={{ height: 600 }} />
      </SettingsPageContainer>
    </div>
  );
}

function createSettingsTestRouter(options?: { readonly appearanceInitialHeight?: number }) {
  const rootRoute = createRootRoute({
    component: () => {
      const navigate = rootRoute.useNavigate();
      return (
        <div>
          <button type="button" onClick={() => void navigate({ to: "/settings" })}>
            Open settings
          </button>
          <button type="button" onClick={() => void navigate({ to: "/" })}>
            Close settings
          </button>
          <button type="button" onClick={() => void navigate({ to: "/settings/appearance" })}>
            Go Appearance
          </button>
          <button
            type="button"
            onClick={() => void navigate({ to: "/settings/appearance", hash: "target-row" })}
          >
            Jump Target
          </button>
          <button
            type="button"
            onClick={() => void navigate({ to: "/settings/jones-code/appearance" })}
          >
            Go Jones Appearance
          </button>
          <Outlet />
        </div>
      );
    },
  });

  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => <div data-testid="main-view">Main view</div>,
  });

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    beforeLoad: ({ location }) => {
      if (location.pathname === "/settings") {
        throw redirect(resolveReopenSettingsRedirect(location.search as Record<string, unknown>));
      }
    },
    component: function SettingsLayout() {
      const pathname = useRenderedSettingsPathname();
      const committedSearch = useLocation({
        select: (location) =>
          location.pathname === pathname ? (location.search as Record<string, unknown>) : null,
      });
      useRecordSettingsNavigation(pathname, committedSearch);
      return <Outlet />;
    },
  });

  const generalRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/general",
    component: () => <TallSettingsPage title="General page" />,
  });

  const appearanceRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/appearance",
    component: () => (
      <TallSettingsPage
        title="Appearance page"
        initialHeight={options?.appearanceInitialHeight ?? 2000}
      />
    ),
  });

  const jonesAppearanceRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "/jones-code/appearance",
    component: () => <TallSettingsPage title="Jones Code Appearance page" />,
  });

  const routeTree = rootRoute.addChildren([
    indexRoute,
    settingsRoute.addChildren([generalRoute, appearanceRoute, jonesAppearanceRoute]),
  ]);

  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

const scrollBox = () => document.querySelector<HTMLElement>("[data-settings-page-scroll]");

function settingsStorageFixture(): Disposable {
  localStorage.removeItem(SETTINGS_NAVIGATION_STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(SETTINGS_NAVIGATION_STORAGE_KEY);
    },
  };
}

describe("settings page and scroll persistence", () => {
  it("reopens on the last visited settings page at the same scroll position", async () => {
    using _storage = settingsStorageFixture();
    const router = createSettingsTestRouter();
    await router.load();
    await using _screen = await render(<RouterProvider router={router} />, { router: false });

    await userEvent.click(page.getByRole("button", { name: "Open settings" }));
    await expect.poll(() => router.state.location.pathname).toBe("/settings/general");

    await userEvent.click(page.getByRole("button", { name: "Go Appearance" }));
    await expect.poll(() => router.state.location.pathname).toBe("/settings/appearance");
    await expect.element(page.getByRole("heading", { name: "Appearance page" })).toBeVisible();

    await act(async () => {
      const box = scrollBox()!;
      box.scrollTop = 520;
      box.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(() => scrollBox()?.scrollTop).toBe(520);

    await userEvent.click(page.getByRole("button", { name: "Close settings" }));
    await expect.element(page.getByTestId("main-view")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Open settings" }));
    await expect.poll(() => router.state.location.pathname).toBe("/settings/appearance");
    await expect.element(page.getByRole("heading", { name: "Appearance page" })).toBeVisible();
    await expect.poll(() => scrollBox()?.scrollTop).toBe(520);
  });

  it("restores scroll position once async settings content finishes growing", async () => {
    using _storage = settingsStorageFixture();
    const firstRouter = createSettingsTestRouter({ appearanceInitialHeight: 2200 });
    await firstRouter.load();
    {
      await using _screen = await render(<RouterProvider router={firstRouter} />, {
        router: false,
      });
      await userEvent.click(page.getByRole("button", { name: "Go Appearance" }));
      await expect.element(page.getByRole("heading", { name: "Appearance page" })).toBeVisible();
      await act(async () => {
        const box = scrollBox()!;
        box.scrollTop = 900;
        box.dispatchEvent(new Event("scroll"));
      });
      await userEvent.click(page.getByRole("button", { name: "Close settings" }));
    }

    const secondRouter = createSettingsTestRouter({ appearanceInitialHeight: 120 });
    await secondRouter.load();
    await using _screen = await render(<RouterProvider router={secondRouter} />, {
      router: false,
    });
    await userEvent.click(page.getByRole("button", { name: "Open settings" }));
    await expect.poll(() => secondRouter.state.location.pathname).toBe("/settings/appearance");
    expect(scrollBox()!.scrollTop).toBeLessThan(900);

    await userEvent.click(page.getByRole("button", { name: "Grow content" }));
    await expect.poll(() => scrollBox()?.scrollTop).toBe(900);
  });

  it("does not override an explicit settings search hash target when clearing the hash", async () => {
    using _storage = settingsStorageFixture();
    const router = createSettingsTestRouter();
    await router.load();
    await using _screen = await render(<RouterProvider router={router} />, { router: false });

    await userEvent.click(page.getByRole("button", { name: "Go Appearance" }));
    await expect.element(page.getByRole("heading", { name: "Appearance page" })).toBeVisible();
    await act(async () => {
      const box = scrollBox()!;
      box.scrollTop = 180;
      box.dispatchEvent(new Event("scroll"));
    });
    await userEvent.click(page.getByRole("button", { name: "Close settings" }));

    await userEvent.click(page.getByRole("button", { name: "Jump Target" }));
    await expect.poll(() => router.state.location.pathname).toBe("/settings/appearance");
    await expect.poll(() => router.state.location.hash).toBe("");
    await expect.poll(() => scrollBox()?.scrollTop ?? 0).toBeGreaterThan(1000);
  });

  it("stops pending async restoration once the user scrolls manually", async () => {
    using _storage = settingsStorageFixture();
    const firstRouter = createSettingsTestRouter({ appearanceInitialHeight: 2200 });
    await firstRouter.load();
    {
      await using _screen = await render(<RouterProvider router={firstRouter} />, {
        router: false,
      });
      await userEvent.click(page.getByRole("button", { name: "Go Appearance" }));
      await expect.element(page.getByRole("heading", { name: "Appearance page" })).toBeVisible();
      await act(async () => {
        const box = scrollBox()!;
        box.scrollTop = 900;
        box.dispatchEvent(new Event("scroll"));
      });
      await userEvent.click(page.getByRole("button", { name: "Close settings" }));
    }

    const secondRouter = createSettingsTestRouter({ appearanceInitialHeight: 120 });
    await secondRouter.load();
    await using _screen = await render(<RouterProvider router={secondRouter} />, {
      router: false,
    });
    await userEvent.click(page.getByRole("button", { name: "Open settings" }));
    await expect.poll(() => secondRouter.state.location.pathname).toBe("/settings/appearance");

    await act(async () => {
      const box = scrollBox()!;
      box.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
      box.scrollTop = 100;
      box.dispatchEvent(new Event("scroll"));
    });
    await userEvent.click(page.getByRole("button", { name: "Grow content" }));
    await expect.poll(() => scrollBox()?.scrollHeight ?? 0).toBeGreaterThan(2000);
    expect(scrollBox()!.scrollTop).toBe(100);
  });

  it("persists and restores the settings sidebar scroll position", async () => {
    using _storage = settingsStorageFixture();
    function SidebarHarness({ activePath }: { readonly activePath: string }) {
      const navRef = useRef<HTMLElement>(null);
      useSettingsSidebarScrollPersistence(navRef);
      return (
        <nav ref={navRef} className="h-[180px] w-[220px]">
          <div data-slot="scroll-area-viewport" className="h-full overflow-y-auto">
            {Array.from({ length: 24 }, (_, index) => {
              const path = `/settings/item-${index}`;
              const isActive = path === activePath;
              return (
                <button
                  key={path}
                  type="button"
                  data-settings-section={path}
                  aria-current={isActive ? "page" : undefined}
                  className="block h-10 w-full text-left"
                >
                  Item {index}
                </button>
              );
            })}
          </div>
        </nav>
      );
    }

    {
      // Item 10 sits at 400..440px, visible inside the 180px viewport scrolled to 360px.
      await using _screen = await render(<SidebarHarness activePath="/settings/item-10" />, {
        router: false,
      });
      const viewport = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
      await act(async () => {
        viewport.scrollTop = 360;
        viewport.dispatchEvent(new Event("scroll"));
      });
      await expect.poll(() => viewport.scrollTop).toBe(360);
    }

    await using _screen = await render(<SidebarHarness activePath="/settings/item-10" />, {
      router: false,
    });
    const reopenedViewport = document.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    await expect.poll(() => reopenedViewport.scrollTop).toBe(360);
  });
});
