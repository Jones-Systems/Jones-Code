import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PauseReport, PauseRule, PauseSettings } from "@t3tools/contracts/jones/usagePause";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { PausePanel } from "./PausePanel";
import "~/index.css";

const now = Date.parse("2026-12-29T07:30:00Z");
const here = EnvironmentId.make("studio");
const driver = ProviderDriverKind.make("codex");
const rule: PauseRule = {
  driver,
  id: "studio-floor",
  floor: 150,
  fallback: 50,
  allow: [],
  expected: [],
  mode: "on",
};
const readings = [70, 80].map((left, i) => ({
  key: "account-" + i,
  label: "Profile " + i,
  driver,
  checked: now,
  reset: null,
  left,
}));
const decision = { readings, at: now, total: 150, reason: "combined" as const };
const entry = {
  threadId: ThreadId.make("plants"),
  runId: RunId.make("one"),
  owner: true,
  title: "Choose plants",
  attempted: false,
  notified: false,
  requested: false,
  state: "held" as const,
  releasedAt: null,
};
function report(selected?: PauseRule): PauseReport {
  const records = selected
    ? [
        {
          origin: here,
          rule: selected,
          decision,
          instances: [],
          trigger: selected.mode === "preview" ? null : decision,
          ...(selected.mode === "preview" ? { preview: decision } : {}),
          entries: selected.mode === "preview" ? [] : [entry],
        },
      ]
    : [];
  return {
    here,
    machines: [
      ...["studio", "build", "office"].map((label, i) => {
        const environmentId = EnvironmentId.make(label);
        return {
          environmentId,
          label,
          receipt: {
            environmentId,
            revision: 1,
            checked: now,
            records: i ? records.map((r) => ({ ...r, entries: [] })) : records,
            readings,
          },
        };
      }),
      { label: "Test server", environmentId: EnvironmentId.make("test"), receipt: null },
    ],
  };
}
it("previews without enabling, shows unknown machines, and scopes Send anyway and Resume these", async () => {
  const save = vi.fn(async (_settings: PauseSettings) => true);
  const panel = (selected?: PauseRule) => (
    <PausePanel
      report={report(selected)}
      settings={{ rules: selected ? [selected] : [], proposal: null }}
      save={save}
    />
  );
  await using screen = await render(panel());
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await button("Add rule").click();
  await expect.element(screen.getByLabelText("Combined floor")).toHaveValue(150);
  await expect.element(screen.getByLabelText("Fallback")).toHaveValue(50);
  await button("Preview only").click();
  const preview = save.mock.calls[0]?.[0].rules[0];
  expect(preview).toMatchObject({
    mode: "preview",
    floor: 150,
    fallback: 50,
    expected: ["account-0", "account-1"],
  });
  await screen.rerender(panel(preview));
  await expect.element(screen.getByText(/Would have paused/)).toBeVisible();
  await button("Turn on").click();
  expect(save.mock.lastCall?.[0].rules[0]).toMatchObject({ mode: "on" });
  await screen.rerender(panel(rule));
  await screen.getByText(/3 of 4 machines confirmed · Test server unknown/).click();
  await expect
    .element(screen.getByRole("link", { name: "Choose plants" }))
    .toHaveAttribute("href", "/studio/plants");
  await button("Send anyway").click();
  expect(save.mock.lastCall?.[0].rules[0]).toEqual({
    ...rule,
    allow: [{ environmentId: here, runId: entry.runId }],
  });
  await button("Resume these").click();
  expect(save.mock.lastCall?.[0].rules).toEqual([{ ...rule, mode: "off" }]);
});
it("keeps readings and receipts available at phone width without write access", async () => {
  await page.viewport(390, 844);
  await using screen = await render(
    <PausePanel report={report(rule)} settings={{ rules: [rule], proposal: null }} />,
  );
  await screen.getByText(/Pause receipt/).click();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("Codex · Paused at 150% left until you resume");
  expect(screen.container.scrollWidth).toBeLessThanOrEqual(390);
});
