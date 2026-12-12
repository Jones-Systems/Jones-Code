// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Dev-only loopback fixture: a native HTTP listener, per-run token file, owned scratch directory, ISO timestamps from epoch milliseconds, and a delay timer that the injected sleep replaces in tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  buildQueueArtifact,
  fixtureQueueSource,
  serializeQueueArtifact,
  sha256Hex,
  writeQueueArtifactFile,
  FIXTURE_STALE_AGE_MS,
  type FixtureQueueItem,
  type QueueMode,
} from "./queueArtifact.ts";

export const FIXTURE_SOURCE_ID = "fixture-voice";
export const FIXTURE_TEXT_PREFIX = "FIXTURE · ";
const SENT_AFTER_MS = 30_000;
const DAY_MS = 86_400_000;
const DEFAULT_HOLD_SECONDS = 30;
const MAX_HOLD_SECONDS = 30;
const SEED_REMAINING_MS = 24_000;
const MAX_BODY_BYTES = 1_048_576;
const WORKSTREAMS = [
  { id: "inferred:fx-alpha", name: `${FIXTURE_TEXT_PREFIX}Alpha workstream` },
  { id: "inferred:fx-beta", name: `${FIXTURE_TEXT_PREFIX}Beta workstream` },
] as const;

export type FixtureProfile = "current" | "legacy" | "future";
const PROFILES: readonly FixtureProfile[] = ["current", "legacy", "future"];
const QUEUE_MODES: readonly QueueMode[] = ["fresh", "stale", "corrupt"];
/** Raw text in the seeded diagnostics manifest. The server's projection must never forward it. */
export const FIXTURE_DIAGNOSTICS_EXCERPT = `${FIXTURE_TEXT_PREFIX}Diagnostics excerpt the server withholds.`;
// One synthetic classifier job for fx-held, mixing scalar fields with raw text and nested detail.
const diagnosticsJobsFor = (draftId: string) =>
  draftId === "fx-held"
    ? [
        {
          job_id: "fx-job-classify",
          state: "completed",
          input_digest: "fx-digest-held",
          manifest: {
            attempt: 1,
            retried: false,
            model: "fixture-classifier",
            excerpt: FIXTURE_DIAGNOSTICS_EXCERPT,
            context: { prompt: FIXTURE_DIAGNOSTICS_EXCERPT },
          },
          requested_model: "fixture-classifier",
          observed_model: "fixture-classifier",
          requested_effort: "low",
          observed_effort: "low",
          validation_outcome: "accepted",
          void_reason: null,
          usage: { input_tokens: 42, output_tokens: 7, note: FIXTURE_DIAGNOSTICS_EXCERPT },
        },
      ]
    : [];
const MUTATIONS = [
  "pause",
  "play",
  "send-now",
  "delete",
  "edit-begin",
  "edit-save",
  "edit-cancel",
] as const;

// oxlint-disable-next-line effecttsgo/extends-native-error -- legacy Jones error class crosses a Promise or host boundary
export class FixtureGuardError extends Error {
  override readonly name = "FixtureGuardError";
}

/**
 * Both user-home sources: `os.homedir()` follows `$HOME`, so an agent with an
 * overridden HOME would otherwise compare against the wrong `~/.t3`.
 */
export const liveUserHomes = (): readonly string[] => {
  const homes = [NodeOS.homedir()];
  try {
    homes.push(NodeOS.userInfo().homedir);
  } catch {
    // No passwd entry: `os.homedir()` is the only source.
  }
  return [...new Set(homes.filter((home) => home !== ""))];
};

const statOrNull = (path: string): NodeFS.Stats | null => {
  try {
    return NodeFS.statSync(path);
  } catch {
    return null;
  }
};
// Identity, not spelling: a case variant (`~/.T3` on macOS) or a symlink is the same inode.
const sameFile = (left: NodeFS.Stats | null, right: NodeFS.Stats | null) =>
  left !== null && right !== null && left.dev === right.dev && left.ino === right.ino;

/**
 * Resolves the fixture home. It refuses an unset home, the live `~/.t3` root,
 * and `~/.t3/userdata` or anything inside it, for every user-home source.
 * Other directories under `~/.t3`, such as `~/.t3/dev` or a nested worktree
 * home `~/.t3/worktrees/<name>/.t3`, are accepted.
 */
export const resolveFixtureHome = (
  home: string | undefined,
  userHomes: string | readonly string[] = liveUserHomes(),
): string => {
  if (home === undefined || home.trim() === "")
    throw new FixtureGuardError("Set T3CODE_HOME or pass --home; the fixture has no default home.");
  let resolved: string;
  try {
    resolved = NodeFS.realpathSync.native(home);
    if (!NodeFS.statSync(resolved).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new FixtureGuardError("The fixture home must be an existing directory.");
  }
  // The home and each of its ancestors, by inode.
  const chain: NodeFS.Stats[] = [];
  for (let path = resolved; ; path = NodePath.dirname(path)) {
    const info = statOrNull(path);
    if (info !== null) chain.push(info);
    if (NodePath.dirname(path) === path) break;
  }
  for (const userHome of typeof userHomes === "string" ? [userHomes] : userHomes) {
    const liveRoot = NodePath.join(userHome, ".t3");
    const live = statOrNull(liveRoot);
    if (sameFile(chain[0] ?? null, live))
      throw new FixtureGuardError("Refusing to run against ~/.t3; use a fresh task-owned home.");
    const userdata = statOrNull(NodePath.join(liveRoot, "userdata"));
    if (chain.some((info) => sameFile(info, userdata)))
      throw new FixtureGuardError(
        "Refusing to run inside ~/.t3/userdata; use a fresh task-owned home.",
      );
  }
  return resolved;
};

type DraftState = "held" | "paused" | "editing" | "blocked" | "released" | "deleted" | "expired";
const OPEN_STATES: readonly DraftState[] = ["held", "paused", "editing", "blocked"];
const isOpen = (draft: { readonly state: DraftState }) => OPEN_STATES.includes(draft.state);
interface StoredDraft {
  readonly id: string;
  state: DraftState;
  revision: number;
  text: string | null;
  edited: boolean;
  editHandle: string | null;
  readonly createdAt: number;
  updatedAt: number;
  dueAt: number | null;
  pausedRemainingMs: number | null;
  readonly expiresAt: number;
  commandId: string | null;
  commandStatus: string | null;
  reason: string | null;
  routingState: string | null;
}
interface StoredDelivery {
  readonly id: string;
  readonly queueRequestId: string | null;
  readonly payloadSha256: string | null;
  readonly payloadHash: string;
  readonly threadId: string;
}
interface StoredCommand {
  readonly id: string;
  readonly deliveries: readonly StoredDelivery[];
  readonly releasedAt: number;
  sentAt: number | null;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}
const reply = (status: number, body: unknown): Reply => ({ status, body });
const notFound = () => reply(404, { detail: "Not Found" });
const iso = (ms: number) => new Date(ms).toISOString();

export interface VoiceReviewFixtureOptions {
  /** Validated by `resolveFixtureHome`; the fixture writes only under `<home>/fixture/`. */
  readonly home: string;
  readonly environmentRef: string;
  /** Loopback port; 0 picks a free one. There is deliberately no host option. */
  readonly port?: number;
  /**
   * Injected wall clock. Queue samples use it directly. Broker time starts at
   * its value when the fixture starts and stays frozen until `advance_ms`
   * moves it, unless `realtime` is set.
   */
  readonly clock?: () => number;
  /** Let broker time follow the wall clock as well as `advance_ms`. */
  readonly realtime?: boolean;
  /** Replaces the response-delay timer so tests never sleep. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Periodic queue sample refresh; omit to refresh only after state changes. */
  readonly queueRefreshMs?: number;
  readonly userHome?: string;
}

export interface VoiceReviewFixture {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly tokenFile: string;
  readonly queuePath: string;
  readonly fixtureDir: string;
  readonly environmentRef: string;
  readonly refreshQueue: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isInt = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

export const startVoiceReviewFixture = async (
  options: VoiceReviewFixtureOptions,
): Promise<VoiceReviewFixture> => {
  const home = resolveFixtureHome(options.home, options.userHome);
  const wallNow = options.clock ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const fixtureDir = NodePath.join(home, "fixture");
  try {
    await NodeFSP.mkdir(fixtureDir, { mode: 0o700 });
  } catch {
    throw new FixtureGuardError(
      "<home>/fixture already exists: another fixture is running, or a previous run was killed. Stop it or remove that directory.",
    );
  }
  const tokenFile = NodePath.join(fixtureDir, "reviewer-token");
  const queuePath = NodePath.join(fixtureDir, "queue-metadata.json");
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const removeFixtureDir = () => NodeFSP.rm(fixtureDir, { recursive: true, force: true });
  let server: NodeHttp.Server | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await NodeFSP.writeFile(tokenFile, `${token}\n`, { mode: 0o600, flag: "wx" });

    let profile: FixtureProfile = "current";
    let delayMs = 0;
    let queueMode: QueueMode = "fresh";
    let offsetMs = 0;
    // Review time for prompts captured after it changes; the seeded held prompt keeps its own.
    let holdSeconds = DEFAULT_HOLD_SECONDS;
    let settingsRevision = 1;
    let captured = 0;
    // Frozen by default, so Held and Paused evidence does not drift while a dev server boots.
    let epoch = wallNow();
    const virtualNow = () => (options.realtime === true ? wallNow() : epoch) + offsetMs;
    const source = fixtureQueueSource(options.environmentRef);

    const drafts = new Map<string, StoredDraft>();
    const commands = new Map<string, StoredCommand>();
    let start = virtualNow();
    const payloadDigest = (draftId: string, deliveryId: string) =>
      sha256Hex(`${FIXTURE_TEXT_PREFIX}payload ${draftId}/${deliveryId}`);
    const seedDraft = (
      id: string,
      text: string,
      patch: Partial<StoredDraft> & { readonly state: DraftState },
    ) =>
      drafts.set(id, {
        id,
        revision: 1,
        text,
        edited: false,
        editHandle: null,
        createdAt: start - 30_000,
        updatedAt: start - 30_000,
        dueAt: null,
        pausedRemainingMs: null,
        expiresAt: start + DAY_MS,
        commandId: null,
        commandStatus: null,
        reason: null,
        routingState: null,
        ...patch,
      });
    const delivery = (draftId: string, n: number, linked: boolean): StoredDelivery => {
      const id = `fx-delivery-${draftId.slice(3)}-${n}`;
      return {
        id,
        queueRequestId: linked ? `fx-req-${draftId.slice(3)}-${n}` : null,
        payloadSha256: linked ? payloadDigest(draftId, id) : null,
        payloadHash: sha256Hex(`envelope ${id}`),
        threadId: `fx-thread-${draftId.slice(3)}-${n}`,
      };
    };
    const seed = () => {
      drafts.clear();
      commands.clear();
      start = virtualNow();
      seedDraft(
        "fx-held",
        `${FIXTURE_TEXT_PREFIX}Held prompt: review me, then send me when I'm ready.`,
        {
          state: "held",
          // Captured 6 s ago with the default 30 s review time.
          createdAt: start - 6_000,
          updatedAt: start - 6_000,
          dueAt: start + SEED_REMAINING_MS,
        },
      );
      seedDraft(
        "fx-blocked",
        `${FIXTURE_TEXT_PREFIX}Blocked prompt: needs a route before it can send.`,
        {
          state: "blocked",
          reason: "route_required",
          routingState: "owner_required",
        },
      );
      const releasedPatch = (status: string, updated: number) => ({
        state: "released" as const,
        revision: 2,
        updatedAt: updated,
        commandStatus: status,
      });
      seedDraft(
        "fx-sent",
        `${FIXTURE_TEXT_PREFIX}Sent prompt: delivered and confirmed in the queue.`,
        { ...releasedPatch("accepted", start - 20_000), commandId: "fx-sent" },
      );
      commands.set("fx-sent", {
        id: "fx-sent",
        deliveries: [delivery("fx-sent", 1, true)],
        releasedAt: start - 20_000,
        sentAt: start - 19_000,
      });
      seedDraft(
        "fx-queued",
        `${FIXTURE_TEXT_PREFIX}Released prompt: two destinations, one without a queue link.`,
        { ...releasedPatch("queued", start - 10_000), commandId: "fx-queued" },
      );
      commands.set("fx-queued", {
        id: "fx-queued",
        deliveries: [delivery("fx-queued", 1, true), delivery("fx-queued", 2, false)],
        releasedAt: start - 10_000,
        sentAt: null,
      });
    };
    seed();

    const release = (draft: StoredDraft, at: number) => {
      draft.state = "released";
      draft.revision += 1;
      draft.updatedAt = at;
      draft.dueAt = null;
      draft.pausedRemainingMs = null;
      draft.reason = null;
      draft.editHandle = null;
      draft.commandId = draft.id;
      draft.commandStatus = "queued";
      commands.set(draft.id, {
        id: draft.id,
        deliveries: [delivery(draft.id, 1, true)],
        releasedAt: at,
        sentAt: at + SENT_AFTER_MS,
      });
    };
    // Time-driven transitions are applied lazily so the injected clock alone moves them. As in
    // the broker, a countdown only displays review time: when it ends the prompt stays held
    // with nothing remaining until someone sends it or it expires.
    const tick = () => {
      const now = virtualNow();
      let changed = false;
      for (const draft of drafts.values()) {
        if (isOpen(draft) && draft.expiresAt <= now) {
          draft.state = "expired";
          draft.revision += 1;
          draft.updatedAt = now;
          draft.text = null;
          draft.dueAt = null;
          draft.editHandle = null;
          changed = true;
        }
      }
      return changed;
    };

    const present = (draft: StoredDraft) => {
      const now = virtualNow();
      const remaining =
        draft.state === "held" && draft.dueAt !== null
          ? Math.max(0, draft.dueAt - now)
          : draft.state === "paused" || draft.state === "editing"
            ? draft.pausedRemainingMs
            : null;
      const routing =
        profile === "future" && draft.id === "fx-held"
          ? "future_routing_state"
          : draft.routingState;
      return {
        id: draft.id,
        source_id: FIXTURE_SOURCE_ID,
        state: draft.state,
        revision: draft.revision,
        text: draft.text,
        transcript_provider: "fixture",
        language: null,
        edited: draft.edited,
        created_at: iso(draft.createdAt),
        updated_at: iso(draft.updatedAt),
        due_at: draft.dueAt === null ? null : iso(draft.dueAt),
        remaining_ms: remaining,
        expires_at: iso(draft.expiresAt),
        command_id: draft.commandId,
        command_status: draft.commandStatus,
        reason: draft.reason,
        server_now: iso(now),
        ...(routing === null ? {} : { routing_state: routing }),
      };
    };

    const queueItems = (): FixtureQueueItem[] =>
      [...commands.values()].flatMap((command) =>
        command.deliveries.flatMap((entry) =>
          entry.queueRequestId === null || entry.payloadSha256 === null
            ? []
            : [
                {
                  requestId: entry.queueRequestId,
                  workstreamId: "fx-alpha",
                  threadId: entry.threadId,
                  payloadSha256: entry.payloadSha256,
                  submittedAtMs: command.releasedAt,
                  handoff:
                    command.sentAt !== null && command.sentAt <= virtualNow()
                      ? {
                          commandId: `fx-native-cmd-${command.id.slice(3)}`,
                          messageId: `fx-native-msg-${command.id.slice(3)}`,
                          turnId: `fx-turn-${command.id.slice(3)}`,
                        }
                      : null,
                },
              ],
        ),
      );

    let writing: Promise<void> = Promise.resolve();
    const refreshQueue = () => {
      writing = writing
        .catch(() => undefined)
        .then(() => {
          const sampled = wallNow();
          const artifact = buildQueueArtifact({
            source,
            observedAtMs: queueMode === "stale" ? sampled - FIXTURE_STALE_AGE_MS : sampled,
            items: queueItems(),
          });
          return writeQueueArtifactFile(queuePath, serializeQueueArtifact(artifact, queueMode));
        });
      return writing;
    };

    const commandBody = (command: StoredCommand) => ({
      id: command.id,
      source_id: FIXTURE_SOURCE_ID,
      deliveries: command.deliveries.map((entry) => ({
        id: entry.id,
        queue_request_id: entry.queueRequestId,
        payload_hash: entry.payloadHash,
        queue_payload_sha256: entry.payloadSha256,
        destination: {
          backend: "fixture",
          instance: "fx-instance",
          thread_id: entry.threadId,
          project_id: null,
        },
      })),
    });

    const recentEntries = () => {
      const entries = [...drafts.values()]
        .filter((d) => d.state === "released" || d.state === "deleted" || d.state === "expired")
        .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
        .map((draft) => {
          const command = draft.commandId === null ? undefined : commands.get(draft.commandId);
          const available = draft.state === "released";
          const links =
            profile === "legacy" || command === undefined
              ? undefined
              : {
                  status: "ready",
                  reason: null,
                  deliveries: commandBody(command)
                    .deliveries.filter((d) => d.queue_request_id !== null)
                    .map((d) => ({
                      delivery_id: d.id,
                      queue_request_id: d.queue_request_id,
                      payload_sha256: d.queue_payload_sha256,
                      destination: d.destination,
                    })),
                  unlinked_delivery_count: command.deliveries.filter(
                    (d) => d.queueRequestId === null,
                  ).length,
                };
          return {
            draft: present(draft),
            ...(links === undefined ? {} : { queue_delivery_links: links }),
            text: draft.text,
            text_state: available ? "available" : draft.state,
            text_origin: available ? "draft" : null,
            original_source_text: draft.text,
            command_id: draft.commandId,
            workstream_refs: [],
          };
        });
      if (profile !== "future") return entries;
      const shaped: unknown[] = entries.map((entry, index) =>
        index === 0
          ? { ...entry, text_state: "future_text_state" }
          : index === 1 && isRecord(entry.queue_delivery_links)
            ? {
                ...entry,
                queue_delivery_links: { ...entry.queue_delivery_links, coverage_hint: "future" },
              }
            : entry,
      );
      shaped.push({ text: `${FIXTURE_TEXT_PREFIX}Malformed future entry without a draft.` });
      return shaped;
    };

    const revisionOf = (body: unknown) =>
      isRecord(body) && isInt(body.expected_revision, 1, Number.MAX_SAFE_INTEGER)
        ? body.expected_revision
        : null;

    const isText = (value: unknown): value is string =>
      typeof value === "string" && value.length <= 100_000 && /\S/.test(value);
    const stopTimer = (draft: StoredDraft, now: number) => {
      if (draft.state !== "held" || draft.dueAt === null) return;
      draft.pausedRemainingMs = Math.max(0, draft.dueAt - now);
      draft.dueAt = null;
    };
    // The route requirement outlives an edit: only a reviewed send with a listed workstream clears it.
    const routeRequired = (draft: StoredDraft) =>
      isOpen(draft) && draft.reason === "route_required";

    const mutate = (id: string, action: string, body: unknown): Reply => {
      const draft = drafts.get(id);
      if (draft === undefined) return reply(404, { detail: "prompt draft not found" });
      const expected = revisionOf(body);
      if (expected === null) return reply(422, { detail: "invalid body" });
      const fields = body as Record<string, unknown>;
      if (action === "edit-save" && !isText(fields.text))
        return reply(422, { detail: "invalid body" });
      if (draft.revision !== expected) return reply(409, { detail: "revision conflict" });
      const now = virtualNow();
      // Edit leases follow the bridge: begin returns a handle; save and cancel must present it.
      const holdsLease =
        draft.state === "editing" &&
        typeof fields.edit_handle === "string" &&
        fields.edit_handle === draft.editHandle;
      let editHandle: string | null = null;
      if (action === "pause" && draft.state === "held") {
        stopTimer(draft, now);
        draft.state = "paused";
      } else if (action === "pause" && draft.state === "editing") {
        // Pause releases an abandoned edit lease, e.g. after a reload lost the handle.
        draft.state = "paused";
        draft.editHandle = null;
      } else if (
        action === "edit-begin" &&
        (draft.state === "held" || draft.state === "paused" || draft.state === "blocked")
      ) {
        stopTimer(draft, now);
        draft.state = "editing";
        editHandle = draft.editHandle = `fx-edit-${NodeCrypto.randomBytes(8).toString("hex")}`;
      } else if ((action === "edit-save" || action === "edit-cancel") && holdsLease) {
        if (action === "edit-save" && isText(fields.text)) {
          draft.text = fields.text;
          draft.edited = true;
        }
        // Save leaves the prompt paused, as the client requires; cancel restores a blocked prompt.
        draft.state = action === "edit-cancel" && routeRequired(draft) ? "blocked" : "paused";
        draft.editHandle = null;
      } else if (action === "play" && draft.state === "paused" && !routeRequired(draft)) {
        // A prompt captured with the countdown off stays held until someone sends it.
        draft.dueAt = draft.pausedRemainingMs === null ? null : now + draft.pausedRemainingMs;
        draft.pausedRemainingMs = null;
        draft.state = "held";
      } else if (
        action === "send-now" &&
        (draft.state === "held" || draft.state === "paused") &&
        !routeRequired(draft)
      ) {
        // A route-required draft needs a destination, which send-now cannot supply.
        release(draft, now);
        return reply(200, { draft: present(draft), edit_handle: null });
      } else if (action === "delete" && isOpen(draft) && draft.state !== "editing") {
        draft.state = "deleted";
        draft.text = null;
        draft.dueAt = null;
        draft.pausedRemainingMs = null;
      } else return reply(409, { detail: "invalid transition" });
      draft.revision += 1;
      draft.updatedAt = now;
      return reply(200, { draft: present(draft), edit_handle: editHandle });
    };

    const sendReviewed = (id: string, body: unknown): Reply => {
      const draft = drafts.get(id);
      if (draft === undefined) return reply(404, { detail: "prompt draft not found" });
      const expected = revisionOf(body);
      if (expected === null) return reply(422, { detail: "invalid body" });
      const {
        workstream_id: workstream,
        text,
        edit_handle: handle,
      } = body as Record<string, unknown>;
      if (
        (workstream !== null && typeof workstream !== "string") ||
        (text !== undefined && typeof text !== "string")
      )
        return reply(422, { detail: "invalid body" });
      // Only the ids send-options lists; the bridge maps 422 and 409 to the same conflict.
      if (typeof workstream === "string" && !WORKSTREAMS.some((w) => w.id === workstream))
        return reply(422, { detail: "workstream not offered" });
      if (draft.revision !== expected) return reply(409, { detail: "revision conflict" });
      if (!isOpen(draft)) return reply(409, { detail: "invalid transition" });
      if (draft.state === "editing" && handle !== draft.editHandle)
        return reply(409, { detail: "edit lease held elsewhere" });
      if (routeRequired(draft) && workstream === null)
        return reply(409, { detail: "route required" });
      if (isText(text) && text !== draft.text) {
        draft.text = text;
        draft.edited = true;
      }
      release(draft, virtualNow());
      return reply(200, { draft: present(draft), edit_handle: null });
    };

    const route = (method: string, url: URL, body: unknown): Reply => {
      tick();
      let segments: string[];
      try {
        segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      } catch {
        return notFound();
      }
      const [v1, area, kind, id, leaf] = segments;
      if (v1 !== "v1") return notFound();
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const bounded = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(limit, 200) : 50;
      if (method === "GET" && area === "prompt-review" && kind === "drafts" && id === undefined) {
        const pending = url.searchParams.get("scope") !== "recent";
        const wanted = (d: StoredDraft) =>
          pending
            ? isOpen(d)
            : d.state === "released" || d.state === "deleted" || d.state === "expired";
        const listed: Record<string, unknown>[] = [...drafts.values()]
          .filter(wanted)
          .slice(0, bounded)
          .map(present);
        const [first] = listed;
        // The future pending list adds an unknown draft key and a draft whose state has no fallback.
        const shaped =
          profile === "future" && pending && first !== undefined
            ? [
                ...listed.map((draft) => ({ ...draft, future_hint: "future" })),
                {
                  ...first,
                  id: "fx-future-state",
                  state: "future_state",
                  text: `${FIXTURE_TEXT_PREFIX}Future draft in a state this server cannot read.`,
                },
              ].slice(0, bounded)
            : listed;
        return reply(200, { server_now: iso(virtualNow()), drafts: shaped });
      }
      if (area === "prompt-review" && kind === "drafts" && id !== undefined) {
        const draft = drafts.get(id);
        if (method === "GET" && leaf === undefined)
          return draft === undefined
            ? reply(404, { detail: "prompt draft not found" })
            : reply(200, present(draft));
        if (method === "GET" && leaf === "send-options")
          return profile === "legacy"
            ? notFound()
            : draft === undefined
              ? reply(404, { detail: "prompt draft not found" })
              : reply(200, {
                  schema: "voice.reviewed-send/v1",
                  workstream_ids: WORKSTREAMS.map((w) => w.id),
                  can_send_without_workstream: !routeRequired(draft),
                });
        if (method === "GET" && leaf === "diagnostics")
          return draft === undefined
            ? reply(404, { detail: "prompt draft not found" })
            : reply(200, {
                schema: "voice.routing-diagnostics/v1",
                draft_id: draft.id,
                source_id: FIXTURE_SOURCE_ID,
                draft_revision: draft.revision,
                routing_state: draft.routingState ?? "unclassified",
                jobs: diagnosticsJobsFor(draft.id),
                unavailable: [],
              });
        if (method === "POST" && leaf === "send-reviewed") return sendReviewed(id, body);
        if (method === "POST" && MUTATIONS.some((action) => action === leaf))
          return mutate(id, leaf ?? "", body);
      }
      if (area === "prompt-review" && kind === "settings" && id === undefined) {
        if (profile === "legacy") return notFound();
        // As in the broker, a missing, repeated or foreign source is outside the reviewer's scope.
        const sources = url.searchParams.getAll("source_id");
        if (method === "GET" && (sources.length !== 1 || sources[0] !== FIXTURE_SOURCE_ID))
          return reply(403, { detail: "source is outside reviewer scope" });
        const view = () => ({
          source_id: FIXTURE_SOURCE_ID,
          hold_seconds: holdSeconds,
          revision: settingsRevision,
        });
        if (method === "GET") return reply(200, view());
        if (method === "PUT") {
          const fields = isRecord(body) ? body : {};
          const keys = Object.keys(fields);
          if (
            keys.length !== 3 ||
            typeof fields.source_id !== "string" ||
            !isInt(fields.hold_seconds, 0, MAX_HOLD_SECONDS) ||
            !isInt(fields.expected_revision, 1, Number.MAX_SAFE_INTEGER)
          )
            return reply(422, { detail: "settings update rejected" });
          if (fields.source_id !== FIXTURE_SOURCE_ID)
            return reply(403, { detail: "source is outside reviewer scope" });
          if (fields.expected_revision !== settingsRevision)
            return reply(409, { detail: "stale settings revision" });
          holdSeconds = fields.hold_seconds;
          settingsRevision += 1;
          return reply(200, view());
        }
      }
      if (method === "GET" && area === "prompt-review" && kind === "recent")
        return reply(200, {
          schema: "voice.recent-prompts/v1",
          server_now: iso(virtualNow()),
          partial: false,
          unavailable: [],
          entries: recentEntries().slice(0, bounded),
        });
      if (method === "GET" && area === "commands" && kind !== undefined && id === undefined) {
        const command = commands.get(kind);
        return command === undefined
          ? reply(404, { detail: "command not found" })
          : reply(200, commandBody(command));
      }
      if (method === "GET" && area === "registry" && kind === "snapshot")
        return reply(200, {
          schema: "voice.registry-read/v1",
          snapshot_revision: 1,
          next_cursor: null,
          partial: false,
          unavailable: [],
          threads: [],
        });
      if (method === "GET" && area === "registry" && kind === "workstreams")
        return reply(200, {
          schema: "voice.registry-read/v1",
          snapshot_revision: 1,
          workstreams: WORKSTREAMS.map((w) => ({
            label_id: w.id,
            name: w.name,
            description: `${FIXTURE_TEXT_PREFIX}Synthetic workstream.`,
            state: "active",
            revision: 1,
            origin: "owner",
          })),
        });
      return notFound();
    };

    const control = (body: unknown): Reply => {
      const known = ["reset", "advance_ms", "profile", "delay_ms", "queue", "capture", "hold"];
      if (!isRecord(body) || Object.keys(body).some((key) => !known.includes(key)))
        return reply(422, { detail: "invalid control body" });
      const { reset, advance_ms, profile: nextProfile, delay_ms, queue, capture, hold } = body;
      if (
        (reset !== undefined && reset !== true) ||
        (advance_ms !== undefined && !isInt(advance_ms, 0, 7 * DAY_MS)) ||
        (delay_ms !== undefined && !isInt(delay_ms, 0, 60_000)) ||
        (nextProfile !== undefined && !PROFILES.some((p) => p === nextProfile)) ||
        (queue !== undefined && !QUEUE_MODES.some((mode) => mode === queue)) ||
        (hold !== undefined && !isInt(hold, 0, MAX_HOLD_SECONDS)) ||
        (capture !== undefined &&
          (!isText(capture) || !(capture as string).startsWith(FIXTURE_TEXT_PREFIX)))
      )
        return reply(422, { detail: "invalid control value" });
      if (reset === true) {
        // Back to startup: the clock re-anchors to now and the seed is rebuilt; other keys apply after.
        offsetMs = 0;
        epoch = wallNow();
        profile = "current";
        delayMs = 0;
        queueMode = "fresh";
        holdSeconds = DEFAULT_HOLD_SECONDS;
        settingsRevision = 1;
        captured = 0;
        seed();
      }
      if (typeof advance_ms === "number") offsetMs += advance_ms;
      if (delay_ms !== undefined) delayMs = delay_ms as number;
      if (typeof nextProfile === "string") profile = nextProfile as FixtureProfile;
      if (typeof queue === "string") queueMode = queue as QueueMode;
      // `hold` changes review time as another reviewer would, so a stale save sees a conflict.
      if (typeof hold === "number") {
        holdSeconds = hold;
        settingsRevision += 1;
      }
      if (typeof capture === "string") {
        // A new prompt follows the current review time; zero leaves it held without a countdown.
        const now = virtualNow();
        captured += 1;
        drafts.set(`fx-new-${captured}`, {
          id: `fx-new-${captured}`,
          revision: 1,
          text: capture,
          edited: false,
          editHandle: null,
          createdAt: now,
          updatedAt: now,
          dueAt: holdSeconds === 0 ? null : now + holdSeconds * 1000,
          pausedRemainingMs: null,
          expiresAt: now + DAY_MS,
          commandId: null,
          commandStatus: null,
          reason: null,
          routingState: null,
          state: "held",
        });
      }
      tick();
      return reply(200, {
        profile,
        delay_ms: delayMs,
        queue: queueMode,
        hold_seconds: holdSeconds,
        offset_ms: offsetMs,
        realtime: options.realtime === true,
        server_now: iso(virtualNow()),
      });
    };

    const authorized = (header: string | undefined) => {
      const expected = NodeCrypto.createHash("sha256").update(`Bearer ${token}`).digest();
      const actual = NodeCrypto.createHash("sha256")
        .update(header ?? "")
        .digest();
      return NodeCrypto.timingSafeEqual(expected, actual);
    };
    const readBody = async (request: NodeHttp.IncomingMessage): Promise<unknown> => {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += (chunk as Buffer).byteLength;
        if (size > MAX_BODY_BYTES) throw new RangeError("body too large");
        chunks.push(chunk as Buffer);
      }
      return size === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString("utf8"));
    };
    const serve = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
      const send = ({ status, body }: Reply) => {
        const payload = JSON.stringify(body);
        response.writeHead(status, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        });
        response.end(payload);
      };
      try {
        // Every route, including control and unknown paths, requires the per-run token.
        if (!authorized(request.headers.authorization))
          return send(reply(401, { detail: "Not authenticated" }));
        const method = request.method ?? "GET";
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        let body: unknown;
        try {
          body = method === "POST" || method === "PUT" ? await readBody(request) : undefined;
        } catch (error) {
          return send(
            error instanceof RangeError
              ? reply(413, { detail: "body too large" })
              : reply(422, { detail: "invalid json" }),
          );
        }
        if (method === "POST" && url.pathname === "/__fixture/control") {
          const result = control(body);
          await refreshQueue();
          return send(result);
        }
        if (delayMs > 0) await sleep(delayMs);
        const result = route(method, url, body);
        if ((method === "POST" || method === "PUT") && result.status === 200) await refreshQueue();
        return send(result);
      } catch {
        return send(reply(500, { detail: "fixture error" }));
      }
    };

    const listener = NodeHttp.createServer((request, response) => void serve(request, response));
    server = listener;
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(options.port ?? 0, "127.0.0.1", () => resolve());
    });
    const address = listener.address();
    if (address === null || typeof address === "string") throw new Error("fixture did not bind");
    await refreshQueue();
    if (options.queueRefreshMs !== undefined) {
      timer = setInterval(() => void refreshQueue().catch(() => undefined), options.queueRefreshMs);
    }

    let closed: Promise<void> | undefined;
    const close = () =>
      (closed ??= (async () => {
        if (timer !== undefined) clearInterval(timer);
        await new Promise<void>((resolve) => {
          listener.close(() => resolve());
          listener.closeAllConnections();
        });
        await writing.catch(() => undefined);
        await removeFixtureDir();
      })());
    return {
      url: `http://127.0.0.1:${address.port}`,
      port: address.port,
      token,
      tokenFile,
      queuePath,
      fixtureDir,
      environmentRef: options.environmentRef,
      refreshQueue,
      close,
    };
  } catch (error) {
    if (timer !== undefined) clearInterval(timer);
    server?.close();
    await removeFixtureDir();
    throw error;
  }
};
