import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { ToastProvider } from "~/components/ui/toast";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { SimulatorVideoSize } from "./SimulatorVideoSize";

const access = {
  httpBase: "http://test/hub",
  wsBase: "ws://test/hub",
  query: { wsTicket: "ticket", hostId: "mini" },
  credentials: false,
};

/** A hub that keeps its setting while viewers come and go. */
function hub(maxDimension: number) {
  const state = { maxDimension, readStatus: 200, writeStatus: 200 };
  const writes: unknown[] = [];
  const urls: string[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    urls.push(url);
    const write = init.method === "PATCH";
    const status = write ? state.writeStatus : state.readStatus;
    if (status !== 200) return new Response("", { status });
    if (write) {
      const body = JSON.parse(String(init.body)) as { maxDimension: number };
      writes.push(body);
      state.maxDimension = body.maxDimension;
    }
    return Response.json({ maxDimension: state.maxDimension, h264Fps: 60 });
  };
  return { state, writes, urls, fetch };
}

async function open(fake: ReturnType<typeof hub>) {
  const resources = new AsyncDisposableStack();
  resources.use(stubGlobal("fetch", fake.fetch));
  const registry = AtomRegistry.make();
  resources.defer(() => registry.dispose());
  const screen = resources.use(
    await render(
      <RegistryContext.Provider value={registry}>
        <ToastProvider>
          <SimulatorVideoSize
            environmentId={EnvironmentId.make("test")}
            access={access}
            deviceId="phone"
          />
        </ToastProvider>
      </RegistryContext.Provider>,
    ),
  );
  const pressed = (name: string) =>
    expect.element(screen.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
  const choose = (name: string) =>
    act(async () => (screen.getByRole("button", { name }).element() as HTMLElement).click());
  return Object.assign(resources, { screen, pressed, choose });
}

it("changes the simulator's video size and shows the real size after a reload", async () => {
  const fake = hub(0);
  {
    await using view = await open(fake);
    await view.pressed("Full");
    await view.choose("Smaller");
    await view.pressed("Smaller");
    expect(fake.writes).toEqual([{ maxDimension: 1280 }]);
  }
  {
    await using view = await open(fake);
    await view.pressed("Smaller");
    await view.choose("Full");
    await view.pressed("Full");
  }
  expect(fake.writes).toEqual([{ maxDimension: 1280 }, { maxDimension: 0 }]);
  expect(new Set(fake.urls)).toEqual(
    new Set([
      "http://test/hub/vendor/serve-sim/helper/phone/stream-settings?wsTicket=ticket&hostId=mini",
    ]),
  );
});

it("keeps the real size and says so when a change is refused", async () => {
  const fake = hub(0);
  fake.state.writeStatus = 403;
  await using view = await open(fake);
  await view.pressed("Full");
  await view.choose("Smaller");
  await expect
    .element(view.screen.getByText("Could not change the video size. Try again."))
    .toBeVisible();
  await view.pressed("Full");
});

it("selects neither size for one it does not know, and hides where there is no setting", async () => {
  {
    await using view = await open(hub(900));
    await expect.element(view.screen.getByRole("button", { name: "Full" })).toBeEnabled();
    expect(view.screen.container.querySelector('[aria-pressed="true"]')).toBeNull();
  }
  const old = hub(0);
  old.state.readStatus = 404;
  await using view = await open(old);
  await expect.element(view.screen.getByText("Video size")).not.toBeInTheDocument();
});

it("follows changes from another viewer while Tools stays open and stops reading on close", async () => {
  using _timers = fakeTimers();
  const fake = hub(0);
  {
    await using view = await open(fake);
    await view.pressed("Full");
    fake.state.maxDimension = 1280;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await view.pressed("Smaller");
    expect(fake.writes).toEqual([]);
  }
  const reads = fake.urls.length;
  await vi.advanceTimersByTimeAsync(6000);
  expect(fake.urls).toHaveLength(reads);
});

it("ignores a delayed refresh that started before a local size change", async () => {
  using _timers = fakeTimers();
  const fake = hub(0);
  const old = Promise.withResolvers<Response>();
  const fetch = fake.fetch;
  let reads = 0;
  fake.fetch = (url, init) =>
    init.method !== "PATCH" && ++reads === 2 ? old.promise : fetch(url, init);
  await using view = await open(fake);
  await view.pressed("Full");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(reads).toBe(2);
  await view.choose("Smaller");
  await view.pressed("Smaller");
  await act(async () => {
    old.resolve(Response.json({ maxDimension: 0 }));
    await vi.advanceTimersByTimeAsync(0);
  });
  await view.pressed("Smaller");
});
