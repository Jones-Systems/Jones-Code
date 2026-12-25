/* oxlint-disable t3code/no-mock-soup-in-tests -- the session needs its native recorder and connection replaced */
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SpeechUpload } from "@t3tools/shared/speech";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

import { chooseVoiceDestination } from "../../state/voice.ts";
import { createEnvironmentTranscriber } from "./environmentTranscriber.ts";
import { globalVoiceSession, type VoiceInputTarget } from "./voiceSession.ts";

const mocks = vi.hoisted(() => ({
  registry: undefined as unknown,
  /** The computer's sign-in on its open connection; null while the connection is down. */
  connection: undefined as unknown,
  fetch: vi.fn<typeof fetch>(),
  deleteRecording: vi.fn(),
  grants: 0,
}));
vi.mock("app-t3voice", () => ({
  T3Voice: class {
    microphonePermission = () => "granted";
    configureRecordingSession = async () => {};
    availableInputs = () => [];
    setPreferredInput = async () => {};
    prepareRecording = async () => "/recordings/voice.m4a";
    startRecording = () => {};
    stopRecording = async () => {};
    releaseRecording = async () => {};
    setKeepAwake = () => {};
    sampleRecording = () => ({ durationMillis: 1_000, metering: -20 });
    decodeRecording = async () => new ArrayBuffer(4);
    deleteRecording = mocks.deleteRecording;
  },
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("../../i18n/messages.ts", () => ({ useMessages: () => String }));
vi.mock("../../platform/deviceSignals.ts", () => ({ onAppStateChange: () => () => {} }));
vi.mock("../../platform/globals.ts", () => ({ platformFetch: mocks.fetch }));
vi.mock("../../platform/native.ts", () => ({ randomUUID: () => `grant-${++mocks.grants}` }));
vi.mock("../../platform/startupTrace.ts", () => ({ onFirstThreadRowsLoaded: () => {} }));
vi.mock("./voiceGrantStorage.ts", () => ({
  readVoiceGrant: async () => null,
  writeVoiceGrant: async () => {},
}));
vi.mock("../../connection/runtime.ts", async () => ({
  connectionAtomRuntime: Atom.runtime((await import("effect/http")).FetchHttpClient.layer),
}));
vi.mock("../../state/preferences.ts", () => {
  const preferences = { dictationEnabled: true };
  return {
    preferencesAtom: Atom.make(preferences),
    readPreferences: () => preferences,
    savePreferences: async () => {},
  };
});
vi.mock("../../state/registry.ts", () => {
  mocks.registry = AtomRegistry.make();
  return { appAtomRegistry: mocks.registry };
});
vi.mock("../../state/environments.ts", () => ({
  environmentPresentations: {
    presentationAtom: Atom.family(() =>
      Atom.make((get) => ({
        connection: { phase: get(connection) === null ? "reconnecting" : "connected" },
        serverConfig: { environment: { capabilities: { voiceTranscription: true } } },
      })),
    ),
  },
}));
vi.mock("../../state/server.ts", () => ({
  environmentSession: {
    sessionStateAtom: Atom.family(() => Atom.make(true)),
    preparedConnectionValueAtom: Atom.family((environmentId: string) =>
      Atom.make((get) =>
        Option.map(Option.fromNullOr(get(connection)), (token) => ({
          environmentId,
          httpBaseUrl: `https://${environmentId}.test`,
          httpAuthorization: { _tag: "Bearer", token },
        })),
      ),
    ),
  },
  sessionHasScope: () => true,
}));
const connection = Atom.make<string | null>("first").pipe(Atom.keepAlive);

describe("dictating to a paired computer", () => {
  const speechStatus = {
    supported: true,
    state: "ready",
    modelId: "fixture",
    model: "Fixture",
    size: 1,
    supportsStreaming: false,
    supportsTranslation: false,
    acceleration: "cpu",
    modelUnloadTimeout: "never",
    gpuDevices: [],
    benchmarkTier: "cpu",
  };

  async function dictate() {
    mocks.fetch.mockReset();
    mocks.deleteRecording.mockReset();
    mocks.fetch.mockImplementation(async (url) =>
      Response.json(String(url).endsWith("/status") ? speechStatus : { text: "what I said" }),
    );
    const { appAtomRegistry: registry } = await import("../../state/registry.ts");
    registry.set(connection, "first");
    await chooseVoiceDestination(EnvironmentId.make("studio"));
    const draft = { text: "" };
    const target: VoiceInputTarget = {
      ownerKey: "studio:thread",
      label: "Thread",
      readDraft: () => ({
        ownerKey: "studio:thread",
        text: draft.text,
        selection: { start: 0, end: 0 },
      }),
      commitDraft: (text) => {
        draft.text = text;
      },
      recordingHandler: null,
    };
    await globalVoiceSession.start(target);
    expect(globalVoiceSession.getSnapshot().state.phase).toBe("recording");
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    return { registry, draft };
  }
  const settled = () =>
    vi.waitFor(() =>
      expect(globalVoiceSession.getSnapshot().state.phase).not.toMatch(/recording|transcribing/),
    );

  it("keeps the recording when the connection drops, and sends it once it is back", async () => {
    const { registry, draft } = await dictate();
    registry.set(connection, null);
    expect(globalVoiceSession.getSnapshot().state.phase).toBe("recording");
    globalVoiceSession.stop();
    await settled();
    expect(globalVoiceSession.getSnapshot().state).toMatchObject({
      phase: "error",
      error: "The environment is not connected.",
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    registry.set(connection, "second");
    expect(mocks.deleteRecording).not.toHaveBeenCalled();
    await globalVoiceSession.retry();
    await settled();
    expect(draft.text).toBe("what I said");
    const [url, request] = mocks.fetch.mock.lastCall!;
    expect(String(url)).toBe("https://studio.test/api/voice/transcribe");
    expect(new Headers(request?.headers).get("authorization")).toBe("Bearer second");
  });

  it("drops the recording when another destination is chosen", async () => {
    const { draft } = await dictate();
    await chooseVoiceDestination(EnvironmentId.make("laptop"));
    expect(globalVoiceSession.getSnapshot().state.phase).toBe("idle");
    globalVoiceSession.stop();
    await settled();
    expect(draft.text).toBe("");
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("createEnvironmentTranscriber", () => {
  it("uploads the decoded 16-bit signed PCM as recorded", async () => {
    const s16le = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
    let uploaded: SpeechUpload | null = null;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "en",
      decode: async () => s16le,
      upload: async (pcm) => {
        uploaded = pcm;
        return "hello world";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    const text = await prepared.transcribe("/tmp/test.m4a", { signal });
    expect(text).toBe("hello world");
    expect(prepared.locale).toBe("en");
    expect(uploaded).toEqual({ s16le });
  });

  it("cancels cleanly if transcription choice changes before upload", async () => {
    let allowed = true;
    let uploadCalls = 0;

    const transcriber = createEnvironmentTranscriber({
      canSend: () => allowed,
      prepare: async () => "auto",
      decode: async () => {
        allowed = false;
        return new Uint8Array(new Int16Array([100, 200]).buffer);
      },
      upload: async () => {
        uploadCalls += 1;
        return "should not run";
      },
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toThrow(
      "Your transcription choice changed.",
    );
    expect(uploadCalls).toBe(0);
  });

  it("rejects empty or odd-length PCM buffers", async () => {
    const transcriber = createEnvironmentTranscriber({
      canSend: () => true,
      prepare: async () => "auto",
      decode: async () => new Uint8Array([1, 2, 3]),
      upload: async () => "unused",
    });

    const signal = new AbortController().signal;
    const prepared = await transcriber.prepare({ signal });
    await expect(prepared.transcribe("/tmp/test.m4a", { signal })).rejects.toThrow(
      "This recording couldn’t be read",
    );
  });
});
