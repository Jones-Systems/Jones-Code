import { APP_IDENTITY } from "../../jones/runtimeIdentity/AppIdentity.ts";
import type { ProviderDriverKind, ProviderReplayTranscript } from "@t3tools/contracts";

import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

export function materializeReplayTranscriptRuntimeInstructions(
  transcript: ProviderReplayTranscript,
  runtime: { readonly driver: ProviderDriverKind; readonly model: string },
): ProviderReplayTranscript {
  if (runtime.driver === "muse") {
    return materializeMuseRuntimeInstructions(transcript, runtime.model);
  }
  const harness =
    runtime.driver === "cursor"
      ? "Cursor"
      : runtime.driver === "grok"
        ? "Grok"
        : runtime.driver === "kiro"
          ? "Kiro"
          : runtime.driver === "acpRegistry"
            ? "acpRegistry"
            : runtime.driver === "fx"
              ? "fx"
              : undefined;
  if (harness === undefined) return transcript;
  const instructions = buildRuntimeInstructions({
    appIdentity: APP_IDENTITY,
    harness,
    model: runtime.model,
  });

  return {
    ...transcript,
    entries: transcript.entries.map((entry) => {
      if (entry.type !== "expect_outbound") return entry;
      const frame = entry.frame;
      if (typeof frame !== "object" || frame === null) return entry;
      if (
        runtime.driver === "cursor" &&
        "type" in frame &&
        frame.type === "run.start" &&
        "message" in frame &&
        typeof frame.message === "string"
      ) {
        return frame.message.endsWith(instructions)
          ? entry
          : { ...entry, frame: { ...frame, message: `${frame.message}\n\n${instructions}` } };
      }
      if (
        "method" in frame &&
        frame.method === "session/prompt" &&
        "params" in frame &&
        typeof frame.params === "object" &&
        frame.params !== null &&
        "prompt" in frame.params &&
        Array.isArray(frame.params.prompt)
      ) {
        const prompt: ReadonlyArray<unknown> = frame.params.prompt;
        const lastPart = prompt.at(-1);
        if (
          typeof lastPart === "object" &&
          lastPart !== null &&
          "type" in lastPart &&
          lastPart.type === "text" &&
          "text" in lastPart &&
          typeof lastPart.text === "string" &&
          // A recording that switched models mid-thread already carries the
          // instructions for the model each prompt ran on.
          (lastPart.text === instructions || lastPart.text.startsWith("<runtime_info>"))
        ) {
          const recorded = rebuildUpstreamRuntimeInfo(lastPart.text, harness);
          if (recorded === undefined) return entry;
          return {
            ...entry,
            frame: {
              ...frame,
              params: {
                ...frame.params,
                prompt: [...prompt.slice(0, -1), { ...lastPart, text: recorded }],
              },
            },
          };
        }
        return {
          ...entry,
          frame: {
            ...frame,
            params: { ...frame.params, prompt: [...prompt, { type: "text", text: instructions }] },
          },
        };
      }
      return entry;
    }),
  };
}

/** Muse records its runtime block as a turn/start input part; swap in this build's text. */
function materializeMuseRuntimeInstructions(
  transcript: ProviderReplayTranscript,
  model: string,
): ProviderReplayTranscript {
  return {
    ...transcript,
    entries: transcript.entries.map((entry) => {
      if (entry.type !== "expect_outbound") return entry;
      const frame = entry.frame;
      if (
        typeof frame !== "object" ||
        frame === null ||
        !("method" in frame) ||
        frame.method !== "turn/start" ||
        !("params" in frame) ||
        typeof frame.params !== "object" ||
        frame.params === null ||
        !("input" in frame.params) ||
        !Array.isArray(frame.params.input)
      ) {
        return entry;
      }
      const params = frame.params;
      const input: ReadonlyArray<unknown> = frame.params.input;
      const reasoningEffort =
        "reasoningEffort" in params && typeof params.reasoningEffort === "string"
          ? params.reasoningEffort
          : undefined;
      const instructions = buildRuntimeInstructions({
        appIdentity: APP_IDENTITY,
        harness: "Muse Code",
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      });
      return {
        ...entry,
        frame: {
          ...frame,
          params: {
            ...params,
            input: input.map((part) =>
              typeof part === "object" &&
              part !== null &&
              "type" in part &&
              part.type === "text" &&
              "text" in part &&
              typeof part.text === "string" &&
              part.text.startsWith("<runtime_info>")
                ? { ...part, text: instructions }
                : part,
            ),
          },
        },
      };
    }),
  };
}

const UPSTREAM_RUNTIME_INFO =
  /^<runtime_info>In case you're asked: you are running in T3 Code through the (.+?) harness(?:, as (.+?))?(?: with (.+?) reasoning effort)?\. No need to mention this otherwise\./;

/**
 * Upstream records a mid-thread model switch with its identity-free T3 block for
 * the prompt's model. Production sends this build's identity, so rebuild that
 * block for the recorded model. Other recorded blocks are kept as recorded.
 */
function rebuildUpstreamRuntimeInfo(text: string, harness: string): string | undefined {
  const match = UPSTREAM_RUNTIME_INFO.exec(text);
  if (match === null || match[1] !== harness) return undefined;
  return buildRuntimeInstructions({
    appIdentity: APP_IDENTITY,
    harness,
    ...(match[2] === undefined ? {} : { model: match[2] }),
    ...(match[3] === undefined ? {} : { reasoningEffort: match[3] }),
  });
}
