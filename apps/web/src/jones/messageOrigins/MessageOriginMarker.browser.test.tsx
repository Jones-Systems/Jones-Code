import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { render } from "../../../test/render";
import { MessageOriginMarker } from "./MessageOriginMarker";

describe("MessageOriginMarker", () => {
  it("renders an always-visible subtle marker for Mobile origins", async () => {
    const screen = await render(
      <SharedTooltipProvider>
        <div className="p-4">
          <MessageOriginMarker
            badge={{
              kind: "mobile",
              label: "Mobile",
              tooltip: "Sent from Mobile Dispatcher",
            }}
          />
        </div>
      </SharedTooltipProvider>,
    );

    const mobile = screen.container.querySelector<HTMLElement>(
      '[data-message-origin-kind="mobile"]',
    );
    expect(mobile?.textContent).toBe("Mobile");
    expect(getComputedStyle(mobile!).opacity).toBe("1");
    expect(mobile?.querySelector("svg")).not.toBeNull();
    expect(mobile?.hasAttribute("data-thread-find-ignore")).toBe(true);
  });

  it("renders an always-visible marker for Jarvis voice origins", async () => {
    const screen = await render(
      <SharedTooltipProvider>
        <div className="p-4">
          <MessageOriginMarker
            badge={{
              kind: "jarvis",
              label: "Jarvis · MacBook",
              tooltip: "Sent from Jarvis · MacBook",
            }}
          />
        </div>
      </SharedTooltipProvider>,
    );

    const jarvis = screen.container.querySelector<HTMLElement>(
      '[data-message-origin-kind="jarvis"]',
    );
    expect(jarvis?.textContent).toBe("Jarvis · MacBook");
    expect(getComputedStyle(jarvis!).opacity).toBe("1");
    expect(jarvis?.querySelector("svg")).not.toBeNull();
  });

  it("renders distinct markers for generic voice and queue origins", async () => {
    const screen = await render(
      <SharedTooltipProvider>
        <div className="flex gap-2 p-4">
          <MessageOriginMarker
            badge={{
              kind: "voice",
              label: "Voice",
              tooltip: "Sent from Voice",
            }}
          />
          <MessageOriginMarker
            badge={{
              kind: "queue",
              label: "Queue",
              tooltip: "Sent via Queue",
            }}
          />
        </div>
      </SharedTooltipProvider>,
    );

    const voice = screen.container.querySelector<HTMLElement>('[data-message-origin-kind="voice"]');
    const queue = screen.container.querySelector<HTMLElement>('[data-message-origin-kind="queue"]');
    expect(voice?.textContent).toBe("Voice");
    expect(queue?.textContent).toBe("Queue");
    expect(voice?.querySelector("svg")).not.toBeNull();
    expect(queue?.querySelector("svg")).not.toBeNull();
  });

  it("stays visible alongside hover-hidden actions and a model switch note", async () => {
    const screen = await render(
      <SharedTooltipProvider>
        <div className="group flex w-full max-w-[80%] items-center justify-end gap-x-2 pe-1">
          <div className="opacity-0" data-testid="hover-actions">
            12:41 PM
          </div>
          <div className="flex min-w-0 items-center justify-end gap-x-1.5">
            <MessageOriginMarker
              badge={{
                kind: "jarvis",
                label: "Jarvis",
                tooltip: "Sent from Jarvis",
              }}
            />
            <span aria-hidden="true">·</span>
            <span data-testid="model-note">Sonnet → Opus</span>
          </div>
        </div>
      </SharedTooltipProvider>,
    );

    const actions = screen.container.querySelector<HTMLElement>('[data-testid="hover-actions"]')!;
    const jarvis = screen.container.querySelector<HTMLElement>(
      '[data-message-origin-kind="jarvis"]',
    )!;
    const note = screen.container.querySelector<HTMLElement>('[data-testid="model-note"]')!;
    expect(getComputedStyle(actions).opacity).toBe("0");
    expect(getComputedStyle(jarvis).opacity).toBe("1");
    expect(getComputedStyle(note).opacity).toBe("1");
  });
});
