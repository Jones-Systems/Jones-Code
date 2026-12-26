import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";

import {
  handleComposerEnter,
  isComposerSubmissionBlocked,
  submitComposerDraft,
} from "./composerSubmission";

describe("submitComposerDraft", () => {
  it("keeps an oversized draft editable and sends a corrected follow-up", () => {
    let draft = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    let validationMessage: string | null = null;
    const dispatchedDrafts: string[] = [];
    const preventDefault = vi.fn();

    const submit = () => {
      const result = submitComposerDraft({
        prompt: draft,
        submissionTarget: "provider-turn",
        event: { preventDefault },
        onSend: () => {
          dispatchedDrafts.push(draft);
        },
      });
      validationMessage = result.validationMessage;
    };

    submit();

    expect(dispatchedDrafts).toEqual([]);
    expect(draft).toHaveLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    expect(validationMessage).toBe(
      "Prompt is 1 character over the 120,000-character limit. Shorten or split it before sending.",
    );
    expect(preventDefault).toHaveBeenCalledOnce();

    draft = "Corrected prompt";
    submit();

    expect(dispatchedDrafts).toEqual(["Corrected prompt"]);
    expect(validationMessage).toBeNull();
  });

  it("does not finish submission when the send boundary rejects composed provider input", () => {
    const preventDefault = vi.fn();

    const result = submitComposerDraft({
      prompt: "Sendable raw draft",
      submissionTarget: "provider-turn",
      event: { preventDefault },
      onSend: () => false,
    });

    expect(result).toEqual({ validationMessage: null, didDispatch: false });
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});

describe("isComposerSubmissionBlocked", () => {
  const sendBlocked = {
    noProviderAvailable: true,
    sendDisabledReason: "Messages loading",
    attachmentBlockReason: null,
    environmentUnavailable: false,
  };

  // regression: #9318
  it("lets a pending answer through while provider-turn sends are blocked", () => {
    expect(
      isComposerSubmissionBlocked({ ...sendBlocked, submissionTarget: "pending-user-input" }),
    ).toBe(false);
    expect(isComposerSubmissionBlocked({ ...sendBlocked, submissionTarget: "provider-turn" })).toBe(
      true,
    );
  });
});

const bareEnter = {
  key: "Enter",
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ctrlKey: false,
  isComposing: false,
  keyCode: 13,
  repeat: false,
};

const enterIntent = {
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  context: {},
  platform: "Linux",
  isSoftwareKeyboardOpen: false,
  hasSoftwareKeyboard: false,
  isDraftThread: false,
  isRunning: true,
  prompt: "",
};

function enterScenario(overrides: Partial<Parameters<typeof handleComposerEnter>[0]> = {}) {
  const onSubmit = vi.fn();
  const onSteerNextQueuedMessage = vi.fn(() => true);
  const options = {
    event: bareEnter,
    intent: enterIntent,
    hasDraftContext: false,
    queueActionDisabled: false,
    onSubmit,
    onSteerNextQueuedMessage,
    ...overrides,
  };
  return { handled: handleComposerEnter(options), onSubmit, onSteerNextQueuedMessage };
}

describe("composer Enter actions", () => {
  it("uses the queue action instead of submitting an empty draft", () => {
    const result = enterScenario();
    expect(result.handled).toBe(true);
    expect(result.onSteerNextQueuedMessage).toHaveBeenCalledOnce();
    expect(result.onSubmit).not.toHaveBeenCalled();
  });

  it("does not drain the next message on a held Enter key", () => {
    const result = enterScenario({ event: { ...bareEnter, repeat: true } });
    expect(result.handled).toBe(true);
    expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
    expect(result.onSubmit).not.toHaveBeenCalled();
  });

  it("retains normal submission when no message is queued", () => {
    const result = enterScenario({ onSteerNextQueuedMessage: vi.fn(() => false) });
    expect(result.onSubmit).toHaveBeenCalledExactlyOnceWith("foreground");
  });

  it.each(["hello", " ", "\n"])("retains the draft send path for %j", (prompt) => {
    const result = enterScenario({
      intent: { ...enterIntent, prompt },
    });
    expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
    expect(result.onSubmit).toHaveBeenCalledExactlyOnceWith("foreground");
  });

  it.each(["hasDraftContext", "queueActionDisabled"] as const)("preserves %s guards", (guard) => {
    const result = enterScenario({ [guard]: true });
    expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
    expect(result.onSubmit).toHaveBeenCalledExactlyOnceWith("foreground");
  });

  it.each(["shiftKey", "altKey", "metaKey", "ctrlKey"] as const)(
    "does not steer with %s",
    (modifier) => {
      const result = enterScenario({ event: { ...bareEnter, [modifier]: true } });
      expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
      if (modifier === "shiftKey") {
        expect(result.handled).toBe(false);
        expect(result.onSubmit).not.toHaveBeenCalled();
      }
    },
  );

  it.each([{ isComposing: true }, { keyCode: 229 }])("ignores IME Enter %j", (event) => {
    const result = enterScenario({ event: { ...bareEnter, ...event } });
    expect(result.handled).toBe(false);
    expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
    expect(result.onSubmit).not.toHaveBeenCalled();
  });

  it("allows bare queue Enter without changing the configured draft shortcut", () => {
    const intent = {
      ...enterIntent,
      sendShortcut: "mod-enter" as const,
      prompt: "",
    };
    const empty = enterScenario({ intent });
    expect(empty.onSteerNextQueuedMessage).toHaveBeenCalledOnce();
    const draft = enterScenario({ intent: { ...intent, prompt: "hello" } });
    expect(draft.handled).toBe(false);
    expect(draft.onSubmit).not.toHaveBeenCalled();
  });
});

describe("composer Enter with V2 submission routes", () => {
  it.each([
    [false, true, false, "alternate"],
    [true, false, false, "background"],
    [true, false, true, "background"],
    [false, false, true, "background"],
  ] as const)(
    "keeps modified Enter for draft=%s running=%s alt=%s",
    (isDraftThread, isRunning, altKey, expected) => {
      const result = enterScenario({
        event: { ...bareEnter, ctrlKey: true, altKey },
        intent: { ...enterIntent, isDraftThread, isRunning },
      });
      expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
      expect(result.onSubmit).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  it("honors a remapped Enter action without replacing the newer send routes", () => {
    const keybindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        {
          key: "alt+enter",
          command: "composer.sendAlternate",
          when: "composerFocus && turnRunning",
        },
      ]),
    );
    const result = enterScenario({
      event: { ...bareEnter, altKey: true },
      intent: { ...enterIntent, keybindings, prompt: "draft" },
    });
    expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
    expect(result.onSubmit).toHaveBeenCalledExactlyOnceWith("alternate");
  });

  it("preserves a background send remapped to bare Enter", () => {
    const keybindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig([
        {
          key: "enter",
          command: "composer.sendBackground",
          when: "composerFocus && draftThreadRoute",
        },
      ]),
    );
    const result = enterScenario({
      intent: { ...enterIntent, keybindings, isDraftThread: true },
    });
    expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
    expect(result.onSubmit).toHaveBeenCalledExactlyOnceWith("background");
  });

  it.each(["Linux", "iPhone"])("steers once with a hardware keyboard on %s", (platform) => {
    const result = enterScenario({
      intent: { ...enterIntent, platform, isSoftwareKeyboardOpen: false },
    });
    expect(result.handled).toBe(true);
    expect(result.onSteerNextQueuedMessage).toHaveBeenCalledOnce();
    expect(result.onSubmit).not.toHaveBeenCalled();
  });

  it("leaves software-keyboard Enter on its existing newline path", () => {
    const result = enterScenario({
      intent: { ...enterIntent, isSoftwareKeyboardOpen: true },
    });
    expect(result.handled).toBe(false);
    expect(result.onSteerNextQueuedMessage).not.toHaveBeenCalled();
    expect(result.onSubmit).not.toHaveBeenCalled();
  });
});
