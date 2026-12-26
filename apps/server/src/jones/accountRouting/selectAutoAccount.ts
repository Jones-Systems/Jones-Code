import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RoutingLaunchSelection } from "@t3tools/contracts/jones/accountRouting";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { normalizeLaunchOptions } from "../mcp/booleanOptionValues.ts";
import { selectionAdmissionReason } from "../threadConfiguration/selectionAdmission.ts";
import { accountIdentityDigest, type AutoLaunchWorkspace } from "./accountBinding.ts";
import {
  blockedKeys,
  currentKey,
  linkAccounts,
  relink,
  relinkPolicy,
  spreadBlocks,
} from "./accountLinks.ts";
import {
  familyAdapterFor,
  noAccountMessage,
  type AccountDrop,
  type AccountDropReason,
  type AccountObservation,
  type PaidUsageEvidence,
} from "./accountObservation.ts";
import { billingAnswers, withoutAnswer } from "./claudeBilling.ts";
import { readRoutingEvidence } from "./policy.ts";
import { reconciledLimits, transientLimits } from "./reactiveAccountLimits.ts";
import { evaluateRoutingPolicy, liveBilling } from "./routingPolicy.ts";
import { RoutingPolicyStore, type makeRoutingPolicyStore } from "./routingPolicyStore.ts";

export class AccountAutoRoutingError extends Schema.TaggedError<AccountAutoRoutingError>()(
  "AccountAutoRoutingError",
  {
    code: Schema.Literals([
      "reuse_existing_thread",
      "unsupported_workspace",
      "unsupported_provider",
      "no_verified_account",
      "fast_mode_disallowed",
      "no_available_allowance",
      "verification_unavailable",
      "previously_rejected",
    ]),
    message: Schema.String,
    reason: Schema.optionalKey(
      Schema.Literals([
        "billing_unverifiable",
        "paid_usage_enabled",
        "phaseStalled",
        "ruleComplete",
      ]),
    ),
    nextResetAt: Schema.optionalKey(Schema.String),
  },
) {}

export const unsupportedAccountRoutingWorkspace = () =>
  new AccountAutoRoutingError({
    code: "unsupported_workspace",
    message: "Auto account routing could not verify the project or worktree directory.",
  });

const verificationUnavailable = () =>
  new AccountAutoRoutingError({
    code: "verification_unavailable",
    message:
      "Auto account routing could not verify current launch settings. Try again or select a specific account.",
  });

const requestsFastMode = (options: ModelSelection["options"]) =>
  options?.some(({ id, value }) => id === "fastMode" && (value === true || value === "true"));

const fastModeDisallowed = () =>
  new AccountAutoRoutingError({
    code: "fast_mode_disallowed",
    message:
      "Claude Auto cannot use Fast Mode because it spends usage credits even with subscription allowance remaining. Turn off Fast Mode or choose a specific account.",
  });

/** A pre-upgrade claim already owns an instance. Check only that binding, never select again. */
export const checkStoredAutoFastMode = Effect.fn("AccountRouting.checkStoredAutoFastMode")(
  function* (selection: ModelSelection) {
    if (!requestsFastMode(selection.options)) return;
    const registry = yield* Effect.serviceOption(ProviderInstanceRegistry.ProviderInstanceRegistry);
    if (Option.isNone(registry)) return yield* verificationUnavailable();
    const instance = yield* registry.value.getInstance(selection.instanceId);
    if (instance === undefined) return yield* verificationUnavailable();
    if (instance.driverKind === "claudeAgent") return yield* fastModeDisallowed();
  },
);

const resetDisplay = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

export interface SelectAutoAccountInput {
  readonly projectId: ProjectId;
  readonly modelSelection: RoutingLaunchSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  /** Resolved launch directory. When omitted, use the expected checkout or project root. */
  readonly cwd?: string;
  readonly expectedWorkspace?: AutoLaunchWorkspace;
  readonly inheritedOptionsForCandidate?: (provider: ServerProvider) => ModelSelection["options"];
  readonly candidateAllowed?: (provider: ServerProvider, selection: ModelSelection) => boolean;
  readonly agentPinHint?: ModelSelection["instanceId"];
  /** A pre-prompt replacement must exclude every alias, even after a fresh healthy probe. */
  readonly excludedAccountDigest?: string;
  readonly preferredInstanceId?: ModelSelection["instanceId"];
  readonly routingPolicyStore?: Pick<
    ReturnType<typeof makeRoutingPolicyStore>,
    "evaluate" | "links"
  >;
}

interface CandidateObservation {
  readonly instance: ProviderInstance;
  readonly snapshot: ServerProvider;
  readonly observation: AccountObservation | PaidUsageEvidence;
}

export const observeRoutingAccounts = Effect.fn("AccountRouting.observeRoutingAccounts")(function* (
  input: SelectAutoAccountInput,
) {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* projects
    .get(input.projectId)
    .pipe(Effect.mapError(verificationUnavailable));
  if (Option.isNone(project) || project.value.deletedAt != null)
    return yield* unsupportedAccountRoutingWorkspace();
  const projectRoot = project.value.workspaceRoot;
  const expected = input.expectedWorkspace;
  if (expected !== undefined && expected.projectRoot !== projectRoot)
    return yield* unsupportedAccountRoutingWorkspace();
  const cwd = input.cwd ?? expected?.worktreePath ?? projectRoot;
  const cwdIdentity = (directory: string) =>
    fs.realPath(directory).pipe(
      Effect.flatMap((physical) =>
        fs
          .stat(physical)
          .pipe(Effect.map((stat) => (stat.type === "Directory" ? physical : undefined))),
      ),
      Effect.orElseSucceed(() => undefined),
    );
  if (!path.isAbsolute(cwd)) return yield* unsupportedAccountRoutingWorkspace();
  const physicalCwd = yield* cwdIdentity(cwd);
  if (physicalCwd === undefined) return yield* unsupportedAccountRoutingWorkspace();
  const rootCwd = cwd === projectRoot ? physicalCwd : yield* cwdIdentity(projectRoot);
  if (
    rootCwd === undefined ||
    (expected?.physicalRoot !== undefined && expected.physicalRoot !== rootCwd)
  )
    return yield* unsupportedAccountRoutingWorkspace();
  if (expected !== undefined) {
    const expectedCwd = expected.worktreePath ?? projectRoot;
    if (expectedCwd !== cwd && (yield* cwdIdentity(expectedCwd)) !== physicalCwd)
      return yield* unsupportedAccountRoutingWorkspace();
  }
  const useWorktree =
    expected === undefined ? physicalCwd !== rootCwd : expected.worktreePath !== null;
  if (physicalCwd === rootCwd) {
    if (yield* managedFolders.isScratchProject(input.projectId))
      return yield* unsupportedAccountRoutingWorkspace();
  } else {
    const git = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
    if (Option.isNone(git)) return yield* unsupportedAccountRoutingWorkspace();
    const registered = yield* git.value
      .listWorktreePaths(projectRoot)
      .pipe(Effect.mapError(unsupportedAccountRoutingWorkspace));
    const found = yield* Effect.findFirst(registered, (candidate) =>
      cwdIdentity(candidate).pipe(Effect.map((physical) => physical === physicalCwd)),
    );
    if (Option.isNone(found)) return yield* unsupportedAccountRoutingWorkspace();
  }

  const { modelSelection } = input;
  const instances = yield* registry.listInstances;
  const requestedInstance =
    "instanceId" in modelSelection
      ? yield* registry.getInstance(modelSelection.instanceId)
      : undefined;
  const family =
    "family" in modelSelection
      ? instances
          .map(familyAdapterFor)
          .find((adapter) => adapter?.driverKind === modelSelection.family)
      : requestedInstance && familyAdapterFor(requestedInstance);
  if (family === undefined) {
    return yield* new AccountAutoRoutingError({
      code: "unsupported_provider",
      message: "Auto account routing requires a configured provider family that supports it.",
    });
  }

  if (family.driverKind === "claudeAgent" && requestsFastMode(modelSelection.options))
    return yield* fastModeDisallowed();

  const initialSettings = yield* settingsService.getSettings.pipe(
    Effect.mapError(verificationUnavailable),
  );
  const projectEnabled = (
    instanceId: ModelSelection["instanceId"],
    settings: typeof initialSettings,
  ) =>
    resolveProjectProviderInstanceEnabled(settings, input.projectId, instanceId) &&
    textGeneratorForSelection(settings, instanceId) === undefined;
  const configured = instances.filter(
    (instance) => instance.driverKind === family.driverKind && instance.enabled,
  );
  const candidates = configured.filter(({ instanceId }) =>
    projectEnabled(instanceId, initialSettings),
  );
  // One fresh observation per candidate and one deadline for the whole pool.
  // Scoped observations never consult cached usage merges or start a conversation.
  // Each verified observation is kept as it completes, so a lagging candidate that hits the
  // deadline cannot discard the others; only completed, verified observations are ever evaluated.
  const completed = new Map<number, CandidateObservation>();
  const modeAdmitted = new Set<ProviderInstanceId>();
  const drops = yield* Ref.make<ReadonlyArray<AccountDrop>>([]);
  const traversal = yield* Effect.forEach(
    candidates,
    Effect.fnUntraced(function* (instance, index) {
      const { instanceId } = instance;
      const drop = (reason: AccountDropReason) =>
        Ref.update(drops, (entries) => [...entries, { instanceId, reason }]);
      const adapter = familyAdapterFor(instance);
      if (!adapter) return yield* drop("providerUnavailable");
      const snapshot = yield* instance.snapshot.getSnapshot;
      if (snapshot.availability === "unavailable") return yield* drop("providerUnavailable");
      let modeUnsupported =
        snapshot.supportedRuntimeModes?.includes(input.runtimeMode) === false ||
        (input.interactionMode === "plan" && snapshot.showInteractionModeToggle === false);
      if (modeUnsupported && !family.requiresPaidSafety) return yield* drop("modeUnsupported");
      // A mode refusal can disqualify a launch but cannot hide a paid sibling.
      // The fallback is promptless and shares the pool's original deadline.
      const recordPaid = (observation: PaidUsageEvidence) => {
        completed.set(index, { instance, snapshot, observation });
      };
      let observation = yield* adapter.observe(
        physicalCwd,
        modeUnsupported ? "approval-required" : input.runtimeMode,
        snapshot,
        recordPaid,
      );
      if (
        !modeUnsupported &&
        family.requiresPaidSafety &&
        observation === "modeUnsupported" &&
        input.runtimeMode !== "approval-required"
      ) {
        modeUnsupported = true;
        observation = yield* adapter.observe(
          physicalCwd,
          "approval-required",
          snapshot,
          recordPaid,
        );
      }
      if (observation === undefined || typeof observation === "string")
        return yield* drop(
          modeUnsupported ? "modeUnsupported" : (observation ?? "identityUnverified"),
        );
      // A stalled final mode check must neither lose verified billing evidence
      // nor admit an alias whose requested mode has not been checked.
      completed.set(index, { instance, snapshot, observation });
      if (modeUnsupported) return yield* drop("modeUnsupported");
      if (instance.runtimeModeLimitsForCwd) {
        const limits = yield* instance.runtimeModeLimitsForCwd(physicalCwd);
        if (limits.some((limit) => limit.mode === input.runtimeMode))
          return yield* drop("modeUnsupported");
      }
      modeAdmitted.add(instanceId);
    }),
    { concurrency: 4, discard: true },
  ).pipe(Effect.timeoutOption("45 seconds"));
  const deadlineReached = Option.isNone(traversal);
  // Candidate order, not completion order, keeps the evaluation below deterministic.
  const observations = [...completed].toSorted(([a], [b]) => a - b).map(([, entry]) => entry);

  const latestProject = yield* projects
    .get(input.projectId)
    .pipe(Effect.mapError(verificationUnavailable));
  if (
    Option.isNone(latestProject) ||
    latestProject.value.deletedAt != null ||
    latestProject.value.workspaceRoot !== projectRoot ||
    (yield* cwdIdentity(projectRoot)) !== rootCwd ||
    (yield* cwdIdentity(cwd)) !== physicalCwd
  )
    return yield* unsupportedAccountRoutingWorkspace();
  const settings = yield* settingsService.getSettings.pipe(
    Effect.mapError(verificationUnavailable),
  );
  const now = yield* Clock.currentTimeMillis;
  const members = [];
  let fastModeExcluded = false;
  const billingObservations = [];
  const accounts = [];
  const dropReasons = new Map(
    (yield* Ref.get(drops)).map(({ instanceId, reason }) => [instanceId, reason]),
  );
  if (deadlineReached) {
    for (const { instanceId } of candidates) {
      if (!modeAdmitted.has(instanceId) && !dropReasons.has(instanceId))
        dropReasons.set(instanceId, "probeTimeout");
    }
  }
  const keyOf = (identity: string) => accountIdentityDigest(family.driverKind, identity);
  const verified = observations.flatMap(({ observation: { accountIdentity, earlierIdentity } }) =>
    earlierIdentity === undefined
      ? []
      : [{ key: keyOf(accountIdentity), earlierKey: keyOf(earlierIdentity) }],
  );
  const service = yield* Effect.serviceOption(RoutingPolicyStore);
  const linkStore =
    input.routingPolicyStore ??
    Option.getOrUndefined(service) ??
    registry.accountRoutingPolicyStore;
  const links = linkStore
    ? yield* linkStore.links.learn(verified).pipe(Effect.mapError(verificationUnavailable))
    : linkAccounts(verified);
  for (const { instance, snapshot, observation } of observations) {
    if (
      !projectEnabled(instance.instanceId, settings) ||
      !Object.is(registry.getCatalogSource(instance.instanceId), instance)
    ) {
      dropReasons.set(instance.instanceId, "providerUnavailable");
      continue;
    }
    // Its launcher can prove only its own key, even when a sibling shows the account's current one.
    const bindingDigest = keyOf(observation.accountIdentity);
    const digest = currentKey(links, bindingDigest);
    const { accountIdentity, earlierIdentity, billingSafety: observedBilling } = observation;
    const billingSafety =
      observedBilling !== undefined && accountIdentity === earlierIdentity
        ? (at: number) => withoutAnswer(observedBilling(at))
        : observedBilling;
    if (family.requiresPaidSafety) {
      billingObservations.push({
        instanceId: instance.instanceId,
        accountKey: digest,
        bindingDigest,
        observe: billingSafety,
      });
    }
    if (!modeAdmitted.has(instance.instanceId) || !("models" in observation)) continue;
    const provider: ServerProvider = {
      ...snapshot,
      installed: true, // The contextual native probe started this exact executable.
      status: "ready",
      auth: { status: "authenticated" },
      models: observation.models.filter((model) => !model.isCustom),
    };
    accounts.push({ instanceId: instance.instanceId, digest });
    const descriptors = provider.models.find(({ slug }) => slug === modelSelection.model)
      ?.capabilities?.optionDescriptors;
    const options = normalizeLaunchOptions(
      descriptors,
      modelSelection.options,
      input.inheritedOptionsForCandidate?.(provider),
    );
    if (family.driverKind === "claudeAgent" && requestsFastMode(options)) {
      fastModeExcluded = true;
      dropReasons.set(instance.instanceId, "modelUnsupported");
      continue;
    }
    const selection: ModelSelection = {
      instanceId: instance.instanceId,
      model: modelSelection.model,
      ...(options === undefined ? {} : { options }),
    };
    if (
      selectionAdmissionReason({
        providers: [provider],
        selection,
        settings,
        projectId: input.projectId,
      }) ||
      input.candidateAllowed?.(provider, selection) === false
    ) {
      dropReasons.set(instance.instanceId, "modelUnsupported");
      continue;
    }
    const allowance = observation.allowance(selection.model, now);
    if (allowance !== undefined) {
      const evidence = readRoutingEvidence(allowance);
      members.push({
        instanceId: instance.instanceId,
        allowance,
        accountIdentityDigest: digest,
        bindingDigest,
        ...(billingSafety === undefined ? {} : { billingSafety }),
        allowanceKey: selection.model,
        ...(evidence === undefined ? {} : { evidence }),
        selection,
      });
    } else {
      dropReasons.set(instance.instanceId, "probeError");
    }
  }

  if (fastModeExcluded && members.length === 0) return yield* fastModeDisallowed();
  return {
    accounts,
    links,
    billingObservations,
    candidateDrops: configured.flatMap(({ instanceId }): ReadonlyArray<AccountDrop> => {
      const reason = projectEnabled(instanceId, settings)
        ? dropReasons.get(instanceId)
        : ("settingsOverride" as const);
      return reason === undefined ? [] : [{ instanceId, reason }];
    }),
    members,
    family: family.driverKind,
    traits: family,
    deadlineReached,
    observedCount: observations.length,
    candidateCount: candidates.length,
    workspace: {
      projectRoot,
      physicalRoot: rootCwd,
      worktreePath: useWorktree ? physicalCwd : null,
    },
  };
});

const assess = Effect.fn("AccountRouting.assess")(function* (
  input: SelectAutoAccountInput,
  mode: "launch" | "preview",
) {
  const observed = yield* observeRoutingAccounts(input);
  const { links } = observed;
  const service = yield* Effect.serviceOption(RoutingPolicyStore);
  const store = Option.getOrUndefined(service);
  const evaluationInput = {
    family: observed.family,
    traits: observed.traits,
    billingObservations: observed.billingObservations,
    candidates: observed.members.filter(
      (member) =>
        input.excludedAccountDigest === undefined ||
        !blockedKeys(links, input.excludedAccountDigest).includes(member.accountIdentityDigest),
    ),
    links,
    ...(input.agentPinHint === undefined ? {} : { agentPinHint: input.agentPinHint }),
    ...(input.preferredInstanceId === undefined
      ? {}
      : { preferredInstanceId: input.preferredInstanceId }),
  };
  const now = yield* Clock.currentTimeMillis;
  const saved =
    mode === "preview"
      ? yield* (store?.peek(observed.family) ?? Effect.undefined).pipe(
          Effect.mapError(verificationUnavailable),
        )
      : undefined;
  const persisted = saved && {
    policy: relinkPolicy(links, saved.policy),
    latches: relink(links, saved.latches),
  };
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const launchStore = input.routingPolicyStore ?? store ?? registry.accountRoutingPolicyStore;
  const live =
    mode === "launch" && launchStore
      ? yield* launchStore.evaluate(evaluationInput).pipe(Effect.mapError(verificationUnavailable))
      : undefined;
  const limits = live
    ? []
    : mode === "preview" && store
      ? yield* store.limits
          .read(observed.family, now)
          .pipe(Effect.mapError(verificationUnavailable))
      : transientLimits(observed.family, now);
  const activeLimits = spreadBlocks(
    links,
    reconciledLimits(relink(links, limits), evaluationInput.candidates, now),
  );
  const answers = billingAnswers(links, liveBilling(observed.billingObservations, now));
  const reportedBilling =
    live || !store || !observed.traits.requiresPaidSafety
      ? undefined
      : yield* store.billing
          .read(now, links, answers)
          .pipe(Effect.mapError(verificationUnavailable));
  const evaluation =
    live ??
    evaluateRoutingPolicy({
      ...evaluationInput,
      limits: activeLimits,
      ...(reportedBilling === undefined ? {} : { reportedBilling }),
      ...(persisted === undefined ? {} : persisted),
      now,
    });
  const provenance = {
    policyRevision: live?.policyRevision ?? persisted?.policy.revision ?? 0,
    familyEpoch: live?.familyEpoch ?? persisted?.policy.epoch ?? 0,
    ruleId: evaluation.ruleId,
    phaseIndex: evaluation.phaseIndex,
    ...(input.agentPinHint === undefined ? {} : { agentPinHint: input.agentPinHint }),
  };
  const winner = evaluation.decision;
  if (mode === "launch" && observed.deadlineReached) {
    if ("instanceId" in winner && winner.allowanceVerified) {
      yield* Effect.logWarning(
        "Auto account routing chose among completed verified observations after its deadline",
        { completed: observed.observedCount, candidates: observed.candidateCount },
      );
    } else if ("instanceId" in winner || winner.reason !== "ruleComplete") {
      return yield* verificationUnavailable();
    }
  }
  return {
    observed,
    evaluation,
    provenance,
    previewPolicy: persisted?.policy,
    previewLimits: activeLimits,
  };
});

export const previewRoutingPolicy = (input: SelectAutoAccountInput) => assess(input, "preview");

/** Bind a fresh launch to an existing native instance without creating any launch state. */
export const selectAutoAccount = Effect.fn("AccountRouting.selectAutoAccount")(function* (
  input: SelectAutoAccountInput,
) {
  const { observed, evaluation, provenance } = yield* assess(input, "launch");
  const winner = evaluation.decision;
  if ("instanceId" in winner) {
    const selected = observed.members.find((member) => member.instanceId === winner.instanceId);
    if (selected === undefined) return yield* verificationUnavailable();
    return {
      modelSelection: selected.selection,
      binding: {
        instanceId: winner.instanceId,
        digest: selected.bindingDigest,
        provenance,
      },
      workspace: observed.workspace,
    };
  }
  const late = observed.candidateDrops.filter(({ reason }) => reason === "probeTimeout");
  // One of these may have been the answer. Unlike a refusal, this code is never saved as final.
  if (late.length > 0 && winner.reason !== "ruleComplete")
    return yield* new AccountAutoRoutingError({
      code: "verification_unavailable",
      message: `Auto account routing ran out of time checking ${late.map(({ instanceId }) => instanceId).join(", ")}, likely because this computer is busy. Nobody needs to sign in. Retry the same launch, or select a specific account.`,
    });
  if (evaluation.candidates.length === 0 && winner.reason !== "ruleComplete") {
    if (observed.family === "claudeAgent" && evaluation.billingDrops.size > 0) {
      const unverified = [...evaluation.billingDrops.values()].includes("billingSafetyUnverified");
      return yield* new AccountAutoRoutingError({
        code: "no_verified_account",
        reason: unverified ? "billing_unverifiable" : "paid_usage_enabled",
        message: unverified
          ? "Claude Auto could not read whether paid extra usage is off for an eligible subscription. Retry, or select a specific Claude account."
          : "Claude Auto excluded the eligible subscriptions because paid extra usage is enabled. Select a specific Claude account, or retry after Claude reports extra usage off.",
      });
    }
    return yield* new AccountAutoRoutingError({
      code: "no_verified_account",
      ...(winner.reason === "phaseStalled" ? { reason: winner.reason } : {}),
      message: noAccountMessage(observed.candidateDrops),
    });
  }
  const nextResetAt =
    winner.nextReset === null
      ? undefined
      : DateTime.formatIso(DateTime.makeUnsafe(winner.nextReset));
  if (winner.reason !== "noAllowance") {
    const reason =
      winner.reason === "ruleComplete"
        ? "Auto account routing is on hold because its active rule has completed."
        : "Auto account routing is waiting for an available account in its active phase.";
    return yield* new AccountAutoRoutingError({
      code: "no_available_allowance",
      reason: winner.reason,
      message:
        winner.nextReset === null
          ? reason
          : `${reason} The next known reset is ${resetDisplay.format(winner.nextReset)}.`,
      ...(nextResetAt === undefined ? {} : { nextResetAt }),
    });
  }
  return yield* new AccountAutoRoutingError({
    code: "no_available_allowance",
    message:
      winner.nextReset === null
        ? "No verified account has enough ordinary subscription allowance. Try after your provider limits reset or select an account explicitly."
        : `No verified account has enough ordinary subscription allowance. The next known eligible reset is ${resetDisplay.format(winner.nextReset)}. Try after it resets or select an account explicitly.`,
    ...(nextResetAt === undefined ? {} : { nextResetAt }),
  });
});
