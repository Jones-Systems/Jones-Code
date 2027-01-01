import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
// oxlint-disable t3code/no-untranslated-copy -- Synthetic scene data, selectors and diagnostics.
import { AuthAdministrativeScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PauseEntry, PauseReport, PauseRule } from "@t3tools/contracts/jones/usagePause";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { page } from "vite-plus/test/browser";
import {
  answerRpc,
  ENVIRONMENT_ID,
  updateFakeServerConfig,
} from "../../../../test/fakeEnvironment";
import type { VisualScene } from "../kit/sdk";

const now = Date.parse("2026-03-17T19:12:28Z");
const at = now - 4 * 60_000;
type Frame = "preview" | "paused" | "incomplete" | "resumed";

function fixture(frame: Frame) {
  const incomplete = frame === "incomplete";
  const preview = frame === "preview";
  const resumed = frame === "resumed";
  const driver = ProviderDriverKind.make("codex");
  const rule: PauseRule = {
    id: "example",
    driver,
    mode: preview ? "preview" : resumed ? "off" : "on",
    floor: 150,
    fallback: incomplete ? null : 50,
    allow: [],
    expected: [],
  };
  const readings = ["Garden", "Studio", "Library"].map((label, i) => ({
    driver,
    label,
    key: label,
    checked: at - i * 1000,
    reset: null,
    left: incomplete && i === 2 ? null : 60 - i * 10,
  }));
  const decision = {
    at,
    readings,
    total: incomplete ? 110 : 150,
    reason: incomplete ? ("incomplete" as const) : ("combined" as const),
  };
  const entry = (id: string, title: string, state: PauseEntry["state"]): PauseEntry => ({
    runId: RunId.make(id),
    threadId: ThreadId.make(id),
    title,
    state,
    owner: id === "map",
    notified: state !== "held",
    attempted: state !== "held",
    requested: false,
    releasedAt: state === "released" ? now - 10_000 : null,
  });
  const machines = ["Studio laptop", "Build box", "Office desktop", "Test server"].map(
    (label, index) => {
      const environmentId = index === 0 ? ENVIRONMENT_ID : EnvironmentId.make("machine-" + index);
      const entries =
        preview || index > 0
          ? []
          : [
              ...(incomplete
                ? []
                : [
                    entry("garden", "Save the garden plan", resumed ? "released" : "running"),
                    entry("catalog", "Update the plant catalog", "stopped"),
                  ]),
              entry("map", "Draw the planting map", resumed ? "released" : "held"),
            ];
      const record = {
        rule,
        origin: ENVIRONMENT_ID,
        trigger: preview ? null : decision,
        decision,
        ...(preview ? { preview: decision } : {}),
        entries,
        instances: [],
      };
      return {
        label,
        environmentId,
        receipt:
          index === 3
            ? null
            : { environmentId, records: [record], revision: 1, checked: now, readings },
      };
    },
  );
  return { rule, report: { here: ENVIRONMENT_ID, machines } satisfies PauseReport };
}

export const usagePause: VisualScene = {
  id: "usagePause",
  title: "Pause rules and machine receipts",
  async run(ctx) {
    await ctx.prepare({ width: 1220, height: 880 });
    let current = fixture("preview");
    using _read = answerRpc("provider.pauseReport", () => Effect.sync(() => current.report));
    const app = await ctx.mountApp({
      route: null,
      threads: [],
      serverCapabilities: { usagePauseRules: true },
      async http(path, fallback) {
        if (path !== "/api/auth/session") return fallback();
        const session = await (await fallback()).json();
        return Response.json({ ...session, scopes: AuthAdministrativeScopes });
      },
    });
    await ctx.waitForVisible('[data-slot="sidebar-inner"]', { label: "workspace" });
    const inView = (element: Element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      return (
        width > 0 &&
        height > 0 &&
        element.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      );
    };
    const show = async (frame: Frame, title: string, text: string, phone = false) => {
      current = fixture(frame);
      await updateFakeServerConfig((config) => ({
        ...config,
        settings: {
          ...config.settings,
          usagePauseRules: { rules: [current.rule], proposal: null },
        },
      }));
      await app.router.navigate({ to: "/settings/threads" });
      const query = serverEnvironment.pauseReport;
      if (query) appAtomRegistry.refresh(query({ environmentId: ENVIRONMENT_ID, input: {} }));
      await ctx.waitForVisible("#usage-limits", { label: "Usage limits" });
      const result = page.getByText(text, { exact: false }).first();
      if (ctx.side === "after") await ctx.waitForVisible(result, { label: text });
      // Navigation can restore the scroll position after the section first renders.
      await ctx.settle();
      const position = () => {
        const details = document.querySelector("#pause-rules details");
        if (details instanceof HTMLDetailsElement) details.open = frame !== "incomplete";
        document
          .querySelector("#usage-limits")
          ?.scrollIntoView({ block: "start", behavior: "instant" });
      };
      position();
      await ctx.settle();
      if (ctx.side === "after") {
        await ctx.waitUntil("the rule and its result to stay in view", () => {
          const heading = document.querySelector("#pause-rules h3");
          const reading = document.querySelector("#pause-rules details[open] li");
          const turnOn = page.getByRole("button", { name: "Turn on", exact: true });
          if (
            heading &&
            inView(heading) &&
            result.elements().some(inView) &&
            (frame !== "resumed" || turnOn.elements().some(inView)) &&
            (frame !== "preview" || (reading && inView(reading)))
          )
            return true;
          position();
          return false;
        });
      }
      await ctx.captureAnchored((phone ? "phone-" : "") + frame, {
        title,
        anchor: "#usage-limits",
        target: "#pause-rules",
        absentOnBaseReason: "Usage limits had no pause controls or receipts.",
      });
    };
    for (const phone of [false, true]) {
      if (phone) await ctx.prepare({ width: 390, height: 844 });
      const title = phone ? "Phone width · " : "";
      await show("preview", title + "Preview only", "Would have paused", phone);
      await show(
        "paused",
        title + "Limit reached, with one machine unknown",
        "Paused at 150%",
        phone,
      );
      await show(
        "incomplete",
        title + "Holding starts on an incomplete reading",
        "Holding new work",
        phone,
      );
      await show("resumed", title + "Rule off, work allowed to start", "Rule off", phone);
    }
  },
};
