import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { openSearchApp } from "./Sidebar.search.fixture";

it("widens the header icon buttons' touch targets without covering each other", async () => {
  expect(matchMedia("(pointer: coarse)").matches).toBe(true);
  const { app } = await openSearchApp();
  await using _app = app;
  // Jones: the project scope trigger keeps its "Filter threads by project" label.
  const projectsLocator = page.getByRole("combobox", { name: "Filter threads by project" });
  await expect.element(projectsLocator).toBeVisible();
  const projects = projectsLocator.element();
  const newThread = page.getByRole("button", { name: "New thread" }).element();
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const box = newThread.getBoundingClientRect();
  expect(hit(box.left + box.width / 2, box.bottom + 8)).toBe(newThread);
  const edge = projects.getBoundingClientRect();
  expect(hit(edge.right - 2, edge.top + edge.height / 2)).toBe(projects);
});
