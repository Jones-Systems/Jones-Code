import { expect, it } from "vite-plus/test";
import { observeSystemResume } from "./systemResume";

it("observes native wakes while visible and removes all listeners on disposal", () => {
  const page = new EventTarget();
  const browser = new EventTarget();
  const native = new EventTarget();
  let count = 0;
  const dispose = observeSystemResume(
    page,
    browser,
    {
      onSystemResume(listener) {
        native.addEventListener("wake", listener);
        return () => native.removeEventListener("wake", listener);
      },
    },
    () => {
      count++;
    },
  );
  browser.dispatchEvent(new Event("focus"));
  browser.dispatchEvent(new Event("pageshow"));
  expect(count).toBe(0);
  native.dispatchEvent(new Event("wake"));
  expect(count).toBe(1);
  dispose();
  native.dispatchEvent(new Event("wake"));
  page.dispatchEvent(new Event("resume"));
  browser.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  expect(count).toBe(1);
});

it.each([undefined, {}])("observes a restored browser page with bridge %j", (bridge) => {
  const page = new EventTarget();
  const browser = new EventTarget();
  let count = 0;
  const dispose = observeSystemResume(page, browser, bridge, () => {
    count++;
  });
  page.dispatchEvent(new Event("resume"));
  expect(count).toBe(1);
  browser.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  expect(count).toBe(2);
  dispose();
});
