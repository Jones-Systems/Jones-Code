import { renderToStaticMarkup } from "react-dom/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";
import { BrowserTabMenu, PrivateSignInWarning } from "./BrowserTabMenu";

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, loaded } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  loaded: [] as string[],
}));

vi.mock("react-native", () => ({ View: Children }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: Children }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: vi.fn() }) }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../components/ui/EmptyState", () => ({ EmptyState: () => null }));
const config = vi.hoisted(() => vi.fn());
vi.mock("../../state/entities", () => ({
  useEnvironmentPreviewTunnelOff: () => false,
  useEnvironmentServerConfig: config,
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ presentationById: new Map() }),
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("./BrowserBar", () => ({
  BrowserChrome: (props: {
    children: (page: { topInset: number; onScrollDirection: () => void }) => ReactNode;
  }) => <>{props.children({ topInset: 0, onScrollDirection: () => {} })}</>,
}));
vi.mock("./TunnelWebView", () => ({
  TunnelWebView: ({ url }: { url: string }) => {
    loaded.push(url);
    return null;
  },
}));

import { LocalPreviewRouteScreen } from "./LocalPreviewRouteScreen";

it("gives the webview only web addresses from the route, on open and on a later link", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const show = (url: string) => {
    loaded.length = 0;
    act(() =>
      root.render(<LocalPreviewRouteScreen route={{ params: { environmentId: "env-1", url } }} />),
    );
    return loaded.at(-1);
  };

  try {
    expect(show("http://0.0.0.0:5173/app")).toBe("http://localhost:5173/app");
    expect(show("javascript:document.title='x'")).toBe("");
    expect(show("https://example.com/docs")).toBe("https://example.com/docs");
    expect(show("file:///data/local/tmp/a.html")).toBe("");
    expect(show("intent://example.com#Intent;scheme=http;end")).toBe("");
  } finally {
    act(() => root.unmount());
  }
});

const { show, run } = vi.hoisted(() => ({ show: vi.fn(), run: vi.fn() }));
vi.mock("../../components/ui/Menu", () => ({
  Menu: (props: unknown) => {
    show(props);
    return null;
  },
}));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../state/preview", () => ({
  previewEnvironment: { close: { permissionAtom: () => true } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => run }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("./useOpenLocalPreview", () => ({
  useOpenLocalPreview: () => vi.fn(),
}));

it("warns about other viewers until the server confirms exclusive sign-in", () => {
  const warning = () =>
    renderToStaticMarkup(<PrivateSignInWarning environmentId={EnvironmentId.make("env")} />);
  config.mockReturnValue({ environment: { capabilities: { previewPrivateSignIn: true } } });
  expect(warning()).toContain("Other viewers may see this page.");
  config.mockReturnValue({
    environment: { capabilities: { previewExclusivePrivateSignIn: true } },
  });
  expect(warning()).toBe("");
});

it("updates the open tab menu when a session event renames the same profile", () => {
  const root = createRoot(document.createElement("div"));
  const renderTab = (profileName: string) => {
    act(() =>
      root.render(
        <BrowserTabMenu
          environmentId={EnvironmentId.make("env")}
          tab={{
            threadId: "thread",
            tabId: "tab",
            profileId: "managed-00000000-0000-4000-a000-000000000001",
            storeClass: "managed-chrome",
            profileName,
            runtime: "server",
            navStatus: { _tag: "Idle" },
            canGoBack: false,
            canGoForward: false,
            updatedAt: "2026-07-13T00:00:00.000Z",
          }}
          streaming
          control={null}
          onTakeControl={() => {}}
        />,
      ),
    );
    return show.mock.calls
      .at(-1)![0]
      .actions.find((action: { id: string }) => action.id === "identity")?.title;
  };
  try {
    expect(renderTab("Work")).toBe("Work");
    expect(renderTab("Home")).toBe("Home");
  } finally {
    act(() => root.unmount());
  }
});

it("offers private sign-in actions only to the owner or a permitted claimant", () => {
  const end = vi.fn(),
    claim = vi.fn();
  const menu = (controller: PreviewStreamControl["controller"], canOperate: boolean) => {
    const control = { controller, canOperate, generation: 1, dialog: null };
    renderToStaticMarkup(
      <BrowserTabMenu
        environmentId={EnvironmentId.make("env")}
        tab={{
          threadId: "thread",
          tabId: "tab",
          runtime: "server",
          privateSignIn: true,
          navStatus: { _tag: "Idle" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-07-13T00:00:00.000Z",
        }}
        streaming={false}
        control={control}
        onEndPrivateSignIn={end}
        onTakeControl={claim}
      />,
    );
    const props = show.mock.calls.at(-1)![0];
    return {
      titles: props.actions.map((a: { title: string }) => a.title),
      press: (event: string) => props.onPressAction({ nativeEvent: { event } }),
    };
  };
  const blocked = menu("another-viewer", false);
  expect(blocked.titles).not.toContain("End private sign-in");
  expect(blocked.titles).toContain("Private sign-in is active in another viewer.");
  blocked.press("end-private");
  const unclaimed = menu("unclaimed", true);
  expect(unclaimed.titles).toContain("Take control");
  unclaimed.press("end-private");
  unclaimed.press("take-control");
  expect(claim).toHaveBeenCalledOnce();
  expect(end).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  const owner = menu("you", true);
  expect(owner.titles).toContain("End private sign-in");
  owner.press("end-private");
  expect(end).toHaveBeenCalledOnce();
});
