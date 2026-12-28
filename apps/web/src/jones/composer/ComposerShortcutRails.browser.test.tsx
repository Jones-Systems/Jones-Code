import "~/index.css";
import { act, render } from "../../../test/render";
import { useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerShortcutRails } from "./ComposerShortcutPlate";
import { ProviderInstanceShortcuts } from "./ProviderInstanceShortcuts";
import { useComposerShortcutRails } from "./composerShortcutRails";
import {
  ComposerLayout,
  ComposerLayoutLane,
  ComposerLayoutHeadline,
  ComposerLayoutFooter,
  ComposerLayoutBody,
  ComposerLayoutActions,
  composerLayoutPromptClassName,
  composerLayoutPlaceholderClassName,
} from "./ComposerLayout";
import {
  ComposerSurface,
  composerMainSurfaceClassName,
} from "../../components/chat/ComposerSurface";
import { ComposerControl } from "../../components/chat/ComposerControl";
import { ComposerPrimaryActions } from "../../components/chat/ComposerPrimaryActions";
import { DraftHeroProjectHeading } from "../../components/chat/DraftHeroProjectHeading";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../../components/ComposerPromptEditorTiptap";

const instanceId = ProviderInstanceId.make("account-1");
let fontsReadyPromise: Promise<FontFaceSet> | undefined;

async function ensureViewport(width: number, height: number) {
  if (innerWidth === width && innerHeight === height) return;
  await page.viewport(width, height);
}

function disableTestEffects(): Disposable {
  const style = document.createElement("style");
  style.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: 0s !important; animation-delay: 0s !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }";
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

function ShortcutRailsFixture({
  width,
  height,
  codex,
  hero,
  accountCount = 9,
  eligible = true,
  initialPrompt = "",
  onAccountSelect,
  onOverlayHeightChange,
}: {
  width: number;
  height: number;
  codex: boolean;
  hero: boolean;
  accountCount?: number;
  eligible?: boolean;
  initialPrompt?: string;
  onAccountSelect: ComponentProps<typeof ProviderInstanceShortcuts>["onSelect"];
  onOverlayHeightChange?: (height: number) => void;
}) {
  const [workspace, setWorkspace] = useState<HTMLDivElement | null>(null);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const bandRef = useRef<HTMLDivElement>(null);
  const accountGroupRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const [prompt, setPrompt] = useState({ value: initialPrompt, cursor: initialPrompt.length });
  const rails = useComposerShortcutRails({
    host,
    workspace,
    formRef,
    bandRef,
    accountGroupRef,
    eligible,
    contentKey: accountCount,
    onOverlayHeightChange,
  });
  const provider = ProviderDriverKind.make(codex ? "codex" : "opencode");
  const model = codex ? "gpt-6.2-sol" : "test-model";
  const models = [{ slug: model, name: model, isCustom: false, capabilities: {} }];
  const entries = deriveProviderInstanceEntries(
    Array.from(
      { length: accountCount },
      (_, index) =>
        ({
          instanceId: ProviderInstanceId.make(`account-${index + 1}`),
          driver: provider,
          displayName: `Account ${index + 1}`,
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-11-16T00:00:00.000Z",
          models,
          slashCommands: [],
          skills: [],
        }) satisfies ServerProvider,
    ),
  );
  const shortcuts = (
    <ComposerShortcutRails bandRef={bandRef} {...rails}>
      <ProviderInstanceShortcuts
        instanceEntries={entries}
        settings={DEFAULT_UNIFIED_SETTINGS}
        activeInstanceId={instanceId}
        model={model}
        lockedProvider={null}
        lockedContinuationGroupKey={null}
        disabled={false}
        visible={rails.visible}
        groupRef={accountGroupRef}
        getModelDisabledReason={() => null}
        onSelect={onAccountSelect}
      />
    </ComposerShortcutRails>
  );
  return (
    <div
      ref={setWorkspace}
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width,
        height,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <header
        data-chat-header
        className="flex h-(--workspace-topbar-height) shrink-0 items-center px-3"
      >
        synthetic-project / New thread
      </header>
      <div data-fixture-canvas className="relative min-h-0 flex-1">
        <ComposerLayout hero={hero}>
          <ComposerLayoutLane>
            <div
              data-chat-composer-stack="true"
              className="pointer-events-auto relative mx-auto w-full max-w-(--chat-content-max-width)"
            >
              {hero ? (
                <ComposerLayoutHeadline>
                  <div className="pb-4">
                    <DraftHeroProjectHeading projectName="synthetic-project">
                      <button type="button">synthetic-project</button>
                    </DraftHeroProjectHeading>
                    <p className="mt-2 text-center text-sm">or start without a project</p>
                  </div>
                </ComposerLayoutHeadline>
              ) : null}
              <ComposerSurface.Shell contextRow>
                <ComposerSurface.Host>
                  <form
                    ref={formRef}
                    data-chat-composer-form="true"
                    onSubmit={(event) => event.preventDefault()}
                  >
                    {host ? createPortal(shortcuts, host) : null}
                    <div
                      data-chat-composer-main-surface="true"
                      className={composerMainSurfaceClassName()}
                    >
                      <ComposerLayoutBody>
                        <ComposerPromptEditorTiptap
                          editorRef={editorRef}
                          value={prompt.value}
                          cursor={prompt.cursor}
                          richTextEnabled={false}
                          contextRecords={new Map()}
                          skills={[]}
                          disabled={false}
                          ariaLabel="Message"
                          placeholder="Ask anything. @ files, $ skills, / commands"
                          className={composerLayoutPromptClassName}
                          placeholderClassName={composerLayoutPlaceholderClassName}
                          onChange={(value, cursor) => setPrompt({ value, cursor })}
                          onPaste={() => {}}
                        />
                      </ComposerLayoutBody>
                      <ComposerLayoutActions className="justify-end gap-2">
                        <ComposerControl aria-label="Model picker">Sol Medium</ComposerControl>
                        <ComposerPrimaryActions
                          compact
                          canOperateThread
                          pendingAction={null}
                          isRunning={false}
                          canInterrupt={false}
                          isSendBusy={false}
                          sendDisabledReason={null}
                          isEnvironmentUnavailable={false}
                          isPreparingWorktree={false}
                          hasSendableContent={prompt.value.length > 0}
                          onPreviousPendingQuestion={() => {}}
                          onInterrupt={() => {}}
                        />
                      </ComposerLayoutActions>
                    </div>
                  </form>
                </ComposerSurface.Host>
                <ComposerSurface.ContextStrip />
              </ComposerSurface.Shell>
              {hero ? <div data-composer-layout-hero-spacer className="h-4 sm:h-5" /> : null}
            </div>
          </ComposerLayoutLane>
          <ComposerLayoutFooter>
            <div ref={setHost} data-chat-composer-shortcut-host="true" />
            <div aria-hidden className="pb-safe">
              <div data-composer-layout-bottom-space className="h-4 sm:h-5" />
            </div>
          </ComposerLayoutFooter>
        </ComposerLayout>
      </div>
    </div>
  );
}

function expectContained(inner: DOMRect, outer: DOMRect) {
  // Browser layout rounds scroll dimensions to whole pixels but retains fractional text bounds.
  expect(inner.left).toBeGreaterThanOrEqual(outer.left - 1);
  expect(inner.right).toBeLessThanOrEqual(outer.right + 1);
  expect(inner.top).toBeGreaterThanOrEqual(outer.top - 1);
  expect(inner.bottom).toBeLessThanOrEqual(outer.bottom + 1);
}

function expectProductionComposerLayout(container: HTMLElement) {
  const canvas = container.querySelector<HTMLElement>("[data-fixture-canvas]")!;
  const header = container.querySelector<HTMLElement>("[data-chat-header]")!;
  const form = container.querySelector<HTMLElement>("[data-chat-composer-form]")!;
  const editor = container.querySelector<HTMLElement>('[role="textbox"]')!;
  const band = container.querySelector<HTMLElement>("[data-chat-composer-shortcut-rails]")!;
  const headline = container.querySelector<HTMLElement>("[data-composer-layout-headline]");
  const bounds = canvas.getBoundingClientRect();
  expect(bounds.top).toBeGreaterThanOrEqual(header.getBoundingClientRect().bottom);
  expectContained(form.getBoundingClientRect(), bounds);
  expectContained(editor.getBoundingClientRect(), form.getBoundingClientRect());
  expectContained(band.getBoundingClientRect(), bounds);
  expect(form.getBoundingClientRect().bottom).toBeLessThanOrEqual(band.getBoundingClientRect().top);
  if (headline && headline.getBoundingClientRect().height > 0) {
    expectContained(headline.getBoundingClientRect(), bounds);
    expect(headline.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      form.getBoundingClientRect().top,
    );
  }
  for (const element of [canvas, band, ...band.querySelectorAll<HTMLElement>("button"), editor]) {
    const rect = element.getBoundingClientRect();
    if (element === canvas || element === band) {
      expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
      expect(element.scrollHeight).toBeLessThanOrEqual(element.clientHeight + 1);
      continue;
    }
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    expect(hit === element || element.contains(hit)).toBe(true);
  }
  const documentScroller = document.scrollingElement!;
  expect(documentScroller.scrollWidth).toBeLessThanOrEqual(documentScroller.clientWidth + 1);
  expect(documentScroller.scrollHeight).toBeLessThanOrEqual(documentScroller.clientHeight + 1);
}

// A 320px window leaves a 296px chat canvas after the production side gutters.
// Group by height first so the viewport switches height only once across the 40-case matrix.
const composerLayoutCases = [240, 800].flatMap((height) =>
  [296, 320, 380, 620, 900].flatMap((width) =>
    [true, false].flatMap((hero) => [true, false].map((codex) => ({ width, height, hero, codex }))),
  ),
);

it.each(composerLayoutCases)(
  "keeps the editor and account rail below the header at $width×$height (hero=$hero, codex=$codex)",
  async ({ width, height, hero, codex }) => {
    using _effects = disableTestEffects();
    await using screen = await render(null, { router: false });
    const { container } = screen;
    await ensureViewport(width, height);
    await (fontsReadyPromise ??= document.fonts.ready);
    const onAccountSelect = vi.fn();
    // Interaction runs once per hero and codex shape: hero at the narrowest canvas, the
    // conversation layout at the widest. Every cell still hit-tests every button.
    const interacts = height === 240 && width === (hero ? 296 : 900);
    await screen.rerender(
      <ShortcutRailsFixture
        hero={hero}
        width={width}
        height={height}
        codex={codex}
        onAccountSelect={onAccountSelect}
      />,
    );
    const band = container.querySelector<HTMLElement>("[data-chat-composer-shortcut-rails]")!;
    const accountGroup = band.querySelector<HTMLElement>(
      '[data-composer-shortcut-group="accounts"]',
    )!;
    const host = band.closest<HTMLElement>("[data-chat-composer-shortcut-host]")!;
    await expect
      .poll(
        () => {
          const bandRect = band.getBoundingClientRect();
          const groupRect = accountGroup.getBoundingClientRect();
          return (
            bandRect.height > 0 &&
            bandRect.height === groupRect.height &&
            bandRect.width === host.clientWidth
          );
        },
        { interval: 10 },
      )
      .toBe(true);
    const bounds = band.getBoundingClientRect();
    expect(bounds.width).toBe(host.clientWidth);
    expect(accountGroup.getBoundingClientRect().left).toBe(bounds.left);
    expect(band.querySelectorAll("[data-composer-shortcut-group]")).toHaveLength(1);
    expectProductionComposerLayout(container);
    expect(getComputedStyle(band).overflowX).toBe("visible");
    expect(getComputedStyle(band).overflowY).toBe("visible");
    const elements = [
      band,
      ...band.querySelectorAll<HTMLElement>(
        "[data-composer-shortcut-group], [data-composer-shortcut-plate], button",
      ),
    ];
    for (const element of elements) {
      const context = JSON.stringify({
        width,
        height,
        codex,
        element: element.tagName,
        label: element.getAttribute("aria-label"),
        className: element.className,
      });
      expect(element.getBoundingClientRect().height).toBeGreaterThan(0);
      expectContained(element.getBoundingClientRect(), bounds);
      expect(element.scrollWidth, context).toBeLessThanOrEqual(element.clientWidth + 1);
      expect(element.scrollHeight, context).toBeLessThanOrEqual(element.clientHeight + 1);
    }
    const accounts = accountGroup.querySelectorAll("button");
    expect(accounts).toHaveLength(9);
    // Every viewport checks that each button is enabled, focusable and hit-tested at its
    // center, which is where a click lands. Clicking, Tab order, Enter and typing do not
    // depend on the viewport, so they run in one short cell for each shape.
    const pointerClickTargets = new Set<HTMLButtonElement>([
      accounts[0]!,
      accounts[accounts.length - 1]!,
    ]);
    for (const button of accounts) {
      expect(button.disabled).toBe(false);
      expect(button.tabIndex).toBe(0);
      const rect = button.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      expect(hit === button || button.contains(hit)).toBe(true);
      if (interacts) {
        if (pointerClickTargets.has(button)) await userEvent.click(button);
        else await act(() => button.click());
      }
    }
    if (interacts) {
      expect(onAccountSelect).toHaveBeenCalledTimes(accounts.length);
      expect(onAccountSelect).toHaveBeenLastCalledWith(
        ProviderInstanceId.make("account-9"),
        codex ? "gpt-6.2-sol" : "test-model",
      );
    }
    for (const button of accounts) {
      expect(button.clientHeight).toBeGreaterThanOrEqual(26);
      expectContained(
        button.querySelector("[data-provider-shortcut-label]")!.getBoundingClientRect(),
        button.getBoundingClientRect(),
      );
    }
    if (!interacts) return;
    const visited = new Set<Element>();
    accounts[0]!.focus();
    for (let index = 0; index < accounts.length; index++) {
      if (document.activeElement) visited.add(document.activeElement);
      await userEvent.keyboard("{Tab}");
    }
    expect([...accounts].every((button) => visited.has(button))).toBe(true);
    const secondAccount = accounts[1]!;
    secondAccount.focus();
    expect(document.activeElement).toBe(secondAccount);
    await userEvent.keyboard("{Enter}");
    expect(onAccountSelect).toHaveBeenLastCalledWith(
      ProviderInstanceId.make("account-2"),
      codex ? "gpt-6.2-sol" : "test-model",
    );
    const editor = container.querySelector<HTMLElement>('[role="textbox"]')!;
    await userEvent.click(editor);
    expect(editor.textContent).toBe("");
    await page.elementLocator(editor).fill("repair");
    expect(editor.textContent).toContain("repair");
    expectProductionComposerLayout(container);
  },
);

it.each([false, true])(
  "keeps a growing focused draft and every shortcut operable in a narrow pane of a wide window (hero=%s)",
  async (hero) => {
    using _effects = disableTestEffects();
    await using screen = await render(null, { router: false });
    const { container } = screen;
    await ensureViewport(900, 240);
    const view = (width: number, height: number) => (
      <ShortcutRailsFixture
        width={width}
        height={height}
        codex
        hero={hero}
        initialPrompt={Array.from({ length: 12 }, (_, index) => `Draft line ${index + 1}`).join(
          "\n",
        )}
        onAccountSelect={vi.fn()}
      />
    );
    await screen.rerender(view(320, 240));
    const band = container.querySelector<HTMLElement>("[data-chat-composer-shortcut-rails]")!;
    await expect
      .poll(() => band.getBoundingClientRect().height, { interval: 10 })
      .toBeGreaterThan(0);
    expectProductionComposerLayout(container);
    const editor = container.querySelector<HTMLElement>('[role="textbox"]')!;
    expect(editor.scrollHeight).toBeGreaterThan(editor.clientHeight);
    await userEvent.click(editor);
    await userEvent.keyboard("continued");
    expect(editor.textContent).toContain("continued");
    expectProductionComposerLayout(container);
    const shortHeight = band.getBoundingClientRect().height;
    await ensureViewport(900, 800);
    await screen.rerender(view(620, 800));
    await expect
      .poll(
        () => container.querySelector<HTMLElement>("[data-chat-composer-overlay]")!.dataset.short,
        { interval: 10 },
      )
      .toBe("false");
    await expect
      .poll(() => band.getBoundingClientRect().height, { interval: 10 })
      .toBe(
        container
          .querySelector<HTMLElement>('[data-composer-shortcut-group="accounts"]')!
          .getBoundingClientRect().height,
      );
    expectProductionComposerLayout(container);
    await ensureViewport(900, 240);
    await screen.rerender(view(320, 240));
    await expect
      .poll(() => band.getBoundingClientRect().height, { interval: 10 })
      .toBe(shortHeight);
    expect(editor.textContent).toContain("continued");
    expectProductionComposerLayout(container);
  },
);

it("reclaims the rail's height when accounts are hidden and measures them when they return", async () => {
  using _effects = disableTestEffects();
  await using screen = await render(null, { router: false });
  const onAccountSelect = vi.fn();
  const view = (accountCount: number, eligible = true) => (
    <ShortcutRailsFixture
      width={380}
      height={800}
      hero={false}
      codex
      accountCount={accountCount}
      eligible={eligible}
      onAccountSelect={onAccountSelect}
    />
  );
  await ensureViewport(380, 800);
  await screen.rerender(view(0));
  const band = screen.container.querySelector<HTMLElement>("[data-chat-composer-shortcut-rails]")!;
  expect(band.getBoundingClientRect().height).toBe(0);
  await expect
    .element(screen.getByRole("group", { name: "Provider accounts" }))
    .not.toBeInTheDocument();

  await screen.rerender(view(1));
  const group = screen.getByRole("group", { name: "Provider accounts" });
  await expect.element(group).toBeVisible();
  const accountHeight = band.getBoundingClientRect().height;
  expect(accountHeight).toBeGreaterThan(0);
  expect(group.element().getBoundingClientRect().height).toBe(accountHeight);

  await screen.rerender(view(1, false));
  const hiddenButton = band.querySelector("button")!;
  expect(band.getBoundingClientRect().height).toBe(0);
  expect(band.inert).toBe(true);
  expect(hiddenButton.disabled).toBe(true);
  expect(hiddenButton.tabIndex).toBe(-1);
  expect(onAccountSelect).not.toHaveBeenCalled();

  await screen.rerender(view(1));
  await expect.element(group.getByRole("button")).toBeVisible();
  expect(band.getBoundingClientRect().height).toBe(accountHeight);
  await userEvent.click(group.getByRole("button"));
  expect(onAccountSelect).toHaveBeenCalledExactlyOnceWith(instanceId, "gpt-6.2-sol");

  await screen.rerender(view(10));
  expect(band.getBoundingClientRect().height).toBe(0);
  expect(band.querySelector("button")).toBeNull();
});

it("publishes the updated composer overlay height synchronously when rails become eligible and ineligible", async () => {
  using _effects = disableTestEffects();
  await using screen = await render(null, { router: false });
  const onOverlayHeightChange = vi.fn();
  const view = (eligible: boolean) => (
    <ShortcutRailsFixture
      width={380}
      height={800}
      hero={false}
      codex
      accountCount={1}
      eligible={eligible}
      onAccountSelect={vi.fn()}
      onOverlayHeightChange={onOverlayHeightChange}
    />
  );
  await ensureViewport(380, 800);
  await screen.rerender(view(false));
  const overlay = screen.container.querySelector<HTMLElement>("[data-chat-composer-overlay]")!;
  const collapsedHeight = overlay.getBoundingClientRect().height;
  expect(onOverlayHeightChange).not.toHaveBeenCalled();

  await screen.rerender(view(true));
  const expandedHeight = overlay.getBoundingClientRect().height;
  expect(expandedHeight).toBeGreaterThan(collapsedHeight);
  expect(onOverlayHeightChange).toHaveBeenCalledExactlyOnceWith(expandedHeight);

  onOverlayHeightChange.mockClear();
  await screen.rerender(view(false));
  expect(overlay.getBoundingClientRect().height).toBe(collapsedHeight);
  expect(onOverlayHeightChange).toHaveBeenCalledExactlyOnceWith(collapsedHeight);
});
