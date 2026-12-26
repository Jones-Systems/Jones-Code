import { it as effectIt } from "@effect/vitest";
import { RegistryContext } from "@effect/atom-react";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { ToastProvider } from "~/components/ui/toast";
import { renewHubAccess } from "~/state/device";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { SimulatorVideoSize } from "./SimulatorVideoSize";

const access = {
  httpBase: "http://test/hub",
  wsBase: "ws://test/hub",
  query: { wsTicket: "ticket", hostId: "mini" },
  credentials: false,
};
const renewedAccess = { ...access, query: { ...access.query, wsTicket: "renewed-ticket" } };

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

async function open(
  fake: ReturnType<typeof hub>,
  renewAccess: (signal: AbortSignal) => Promise<typeof access | "denied" | null> = async () => null,
) {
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
            renewAccess={renewAccess}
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

it("renews a ticket on 401, then polls and saves with the renewed access", async () => {
  using _timers = fakeTimers();
  const fake = hub(0);
  const fetch = fake.fetch;
  let expired = false;
  fake.fetch = (url, init) => {
    const ticket = new URL(url).searchParams.get("wsTicket");
    if (expired && ticket === access.query.wsTicket) {
      fake.urls.push(url);
      return Promise.resolve(new Response("", { status: 401 }));
    }
    return fetch(url, init);
  };
  const renew = vi.fn(async () => renewedAccess);
  await using view = await open(fake, renew);
  await view.pressed("Full");

  expired = true;
  fake.state.maxDimension = 1280;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  expect(renew).toHaveBeenCalledTimes(1);
  const tickets = () => fake.urls.map((url) => new URL(url).searchParams.get("wsTicket"));
  expect(tickets()).toEqual(["ticket", "ticket", "renewed-ticket"]);
  await view.pressed("Smaller");

  fake.state.maxDimension = 0;
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
  await view.pressed("Full");
  await view.choose("Smaller");
  expect(tickets().slice(3)).toEqual(["renewed-ticket", "renewed-ticket"]);
  expect(fake.writes).toEqual([{ maxDimension: 1280 }]);
  expect(renew).toHaveBeenCalledTimes(1);
});

it("renews again after a later expiry, and keeps polling when a renewal fails", async () => {
  using _timers = fakeTimers();
  const fake = hub(0);
  const fetch = fake.fetch;
  let valid = "ticket";
  fake.fetch = (url, init) =>
    new URL(url).searchParams.get("wsTicket") === valid
      ? fetch(url, init)
      : Promise.resolve(new Response("", { status: 401 }));
  const issued = [null, "second", "third"];
  const renew = vi.fn(async () => {
    const wsTicket = issued.shift();
    return wsTicket == null ? null : { ...access, query: { ...access.query, wsTicket } };
  });
  const poll = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
  await using view = await open(fake, renew);
  await view.pressed("Full");

  valid = "second";
  fake.state.maxDimension = 1280;
  await poll();
  await view.pressed("Full");
  await poll();
  await view.pressed("Smaller");

  valid = "third";
  await view.choose("Full");
  await view.pressed("Full");
  expect(fake.writes).toEqual([{ maxDimension: 0 }]);
  fake.state.maxDimension = 1280;
  await poll();
  await view.pressed("Smaller");
  expect(renew).toHaveBeenCalledTimes(3);
});

it.each([401, 403])("stops polling after a terminal %i", async (status) => {
  using _timers = fakeTimers();
  const fake = hub(0);
  const renew = vi.fn(async () => renewedAccess);
  await using view = await open(fake, renew);
  await view.pressed("Full");
  fake.state.readStatus = status;

  await act(async () => {
    await vi.advanceTimersByTimeAsync(9000);
  });
  expect(renew).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  expect(fake.urls).toHaveLength(status === 401 ? 3 : 2);
});

it("stops polling when the renewal itself is denied", async () => {
  using _timers = fakeTimers();
  const fake = hub(0);
  const renew = vi.fn(async () => "denied" as const);
  await using view = await open(fake, renew);
  await view.pressed("Full");
  fake.state.readStatus = 401;

  await act(async () => {
    await vi.advanceTimersByTimeAsync(9000);
  });
  expect(renew).toHaveBeenCalledTimes(1);
  expect(fake.urls).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

const answer =
  (status: number, body: unknown = {}) =>
  async () =>
    Response.json(body, { status });
effectIt.effect.each([
  [
    "a revoked session",
    answer(401, {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace",
    }),
    "denied",
  ],
  [
    "a missing scope",
    answer(403, {
      _tag: "EnvironmentScopeRequiredError",
      code: "insufficient_scope",
      requiredScope: "orchestration:read",
      traceId: "trace",
    }),
    "denied",
  ],
  ["an unexplained 401", answer(401), "denied"],
  ["an unexplained 403", answer(403), "denied"],
  ["a server error", answer(503), null],
  ["a lost connection", () => Promise.reject(new TypeError("Failed to fetch")), null],
  [
    "a new ticket",
    answer(200, { ticket: "fresh", expiresAt: "2099-01-01T00:00:00.000Z" }),
    { query: { wsTicket: "fresh", hostId: "mini" } },
  ],
] as const)("reads %s from the ticket request", ([, respond, expected]) =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("remote");
    const outcome = yield* renewHubAccess(
      {
        environmentId,
        label: "Remote",
        httpBaseUrl: "https://remote.example/",
        socketUrl: "wss://remote.example/ws",
        httpAuthorization: { _tag: "Bearer", token: "synthetic" },
        target: new BearerConnectionTarget({
          environmentId,
          label: "Remote",
          connectionId: "remote",
        }),
      },
      "mini",
    );
    if (expected === null || expected === "denied") expect(outcome).toBe(expected);
    else expect(outcome).toMatchObject(expected);
  }).pipe(Effect.provide(layerRemoteHttpClient(respond))),
);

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
