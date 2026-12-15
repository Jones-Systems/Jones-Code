import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { SharedTooltipProvider } from "../../components/ui/shared-tooltip";
import { render } from "../../../test/render";
import { MessageOriginMarker } from "./MessageOriginMarker";

describe("MessageOriginMarker", () => {
  it("renders always-visible subtle markers for Mobile and Jarvis origins", async () => {
    const screen = await render(
      <SharedTooltipProvider>
        <div className="flex flex-col gap-2 p-4">
          <MessageOriginMarker
            badge={{
              kind: "mobile",
              label: "Mobile",
              tooltip: "Sent from Mobile Dispatcher",
            }}
          />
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

    const mobile = screen.container.querySelector<HTMLElement>('[data-message-origin-kind="mobile"]');
    const jarvis = screen.container.querySelector<HTMLElement>('[data-message-origin-kind="jarvis"]');
    expect(mobile?.textContent).toBe("Mobile");
    expect(jarvis?.textContent).toBe("Jarvis · MacBook");
    expect(getComputedStyle(mobile!).opacity).toBe("1");
    expect(getComputedStyle(jarvis!).opacity).toBe("1");
    expect(mobile?.querySelector("svg")).not.toBeNull();
    expect(jarvis?.querySelector("svg")).not.toBeNull();
  });
});
