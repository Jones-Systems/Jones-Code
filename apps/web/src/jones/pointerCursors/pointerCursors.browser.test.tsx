import "~/index.css";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";

const options = { router: false, locale: false } as const;

function cursors(container: HTMLElement, ids: readonly string[]) {
  return Object.fromEntries(
    ids.map((id) => {
      const element = container.querySelector(`[data-testid="${id}"]`);
      if (!element) throw new Error(`Missing fixture element ${id}`);
      return [id, getComputedStyle(element).cursor];
    }),
  );
}

it("shows the pointer cursor on interactive controls that carry no cursor utility", async () => {
  await using screen = await render(
    <div>
      <button type="button" data-testid="button">
        <span data-testid="button-child">Open</span>
      </button>
      <div role="button" tabIndex={0} data-testid="role-button">
        Toggle
      </div>
      <a href="https://example.com" data-testid="link">
        Link
      </a>
      <div role="tab" data-testid="tab">
        Tab
      </div>
      <div role="menuitem" data-testid="menu-item">
        Item
      </div>
      <input type="checkbox" data-testid="checkbox" />
      <select data-testid="select">
        <option>One</option>
      </select>
    </div>,
    options,
  );

  expect(
    cursors(screen.container, [
      "button",
      "button-child",
      "role-button",
      "link",
      "tab",
      "menu-item",
      "checkbox",
      "select",
    ]),
  ).toEqual({
    button: "pointer",
    "button-child": "pointer",
    "role-button": "pointer",
    link: "pointer",
    tab: "pointer",
    "menu-item": "pointer",
    checkbox: "pointer",
    select: "pointer",
  });
});

it("keeps disabled controls, text inputs and explicit cursor utilities on their own cursor", async () => {
  await using screen = await render(
    <div>
      <button type="button" disabled data-testid="disabled">
        Off
      </button>
      <button type="button" aria-disabled="true" data-testid="aria-disabled">
        Off
      </button>
      <div role="menuitem" data-disabled="" data-testid="data-disabled">
        Off
      </div>
      <input type="text" data-testid="text" />
      <textarea data-testid="textarea" />
      <button type="button" className="cursor-grab" data-testid="grab">
        Drag
      </button>
      <button type="button" className="cursor-col-resize" data-testid="resize">
        Resize
      </button>
      <button type="button" className="cursor-not-allowed" data-testid="not-allowed">
        No
      </button>
      <button type="button" className="cursor-default" data-testid="default">
        Default
      </button>
    </div>,
    options,
  );

  expect(
    cursors(screen.container, [
      "disabled",
      "aria-disabled",
      "data-disabled",
      "text",
      "textarea",
      "grab",
      "resize",
      "not-allowed",
      "default",
    ]),
  ).toEqual({
    disabled: "default",
    "aria-disabled": "default",
    "data-disabled": "auto",
    text: "text",
    textarea: "text",
    grab: "grab",
    resize: "col-resize",
    "not-allowed": "not-allowed",
    default: "default",
  });
});
