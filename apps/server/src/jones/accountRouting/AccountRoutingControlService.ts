import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AccountRoutingControlError,
  AutoRoutingFamily,
  type AccountRoutingPreview,
  type AccountRoutingPreviewInput,
  type AccountRoutingProvenance,
  type AccountRoutingRearmInput,
  type AccountRoutingUpdateInput,
  type FamilyRoutingPolicy,
} from "@t3tools/contracts/jones/accountRouting";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { makeJonesTablePresence } from "../persistence/JonesTablePresence.ts";
import { makeAccountBindingStore } from "./accountBindingStore.ts";
import { currentKey, namesAccount } from "./accountLinks.ts";
import { candidateDrop } from "./accountObservation.ts";
import { billingAnswers } from "./claudeBilling.ts";
import { matchingLimit } from "./reactiveAccountLimits.ts";
import { paidSafety } from "./policy.ts";
import {
  billingSnapshot,
  UNOBSERVED,
  activeRoutingRule,
  deduplicateCandidatesByAccount,
  isAccountInPreferredSet,
  liveBilling,
  reroutesAgentPins,
} from "./routingPolicy.ts";
import {
  InvalidRoutingPolicy,
  RoutingPolicyRevisionConflict,
  RoutingPolicyStore,
} from "./routingPolicyStore.ts";
import { observeRoutingAccounts, previewRoutingPolicy } from "./selectAutoAccount.ts";

const unavailable = () =>
  new AccountRoutingControlError({
    code: "verification_unavailable",
    message: "Account routing could not verify the current server policy or account evidence.",
  });

const invalid = (message: string) =>
  new AccountRoutingControlError({ code: "invalid_request", message });

const conflict = (actualRevision: number) =>
  new AccountRoutingControlError({
    code: "revision_conflict",
    message: `The account routing policy changed. Read revision ${actualRevision} before retrying.`,
    actualRevision,
  });

const isControlError = Schema.is(AccountRoutingControlError);
const isRevisionConflict = Schema.is(RoutingPolicyRevisionConflict);
const isInvalidPolicy = Schema.is(InvalidRoutingPolicy);
type PreviewCandidate = NonNullable<(typeof AccountRoutingPreview.Type)["candidates"]>[number];

const fromStore = (error: { readonly _tag: string; readonly message?: string }) => {
  if (isControlError(error)) return error;
  if (isRevisionConflict(error)) return conflict(error.actualRevision);
  if (isInvalidPolicy(error)) return invalid(error.message);
  return unavailable();
};

function boundAccountStaleness(
  {
    observed,
    evaluation,
    previewPolicy,
    previewLimits,
    provenance,
  }: Effect.Success<ReturnType<typeof previewRoutingPolicy>>,
  savedKey: string,
  { instanceId, model }: ModelSelection,
  stored: AccountRoutingProvenance | undefined,
): boolean | undefined {
  const boundKey = currentKey(observed.links, savedKey);
  // Baseline preferences are built from completed probes. Only an explicit rule
  // can exclude a missing account by preferred-set membership alone.
  const member = evaluation.launchCandidates.find(
    (candidate) => candidate.accountIdentityDigest === boundKey,
  );
  // Resolve the freshest compatible reading before billing filters out launchers.
  const [observedAccount] = deduplicateCandidatesByAccount(
    observed.members.filter((candidate) => candidate.accountIdentityDigest === boundKey),
  );
  const billing =
    evaluation.billingSafety.find(
      (row) => row.instanceId === instanceId && row.accountKey === boundKey,
    )?.decision ?? paidSafety(UNOBSERVED, evaluation.reportedBilling.get(savedKey)?.state);
  if (
    previewPolicy?.exclude.includes(boundKey) ||
    (evaluation.preferenceSource === "rule" && !isAccountInPreferredSet(evaluation, boundKey)) ||
    evaluation.billingSafety.some((row) => row.accountKey === boundKey && row.status === "on") ||
    // A worker whose own check failed has no row above. Its account's saved report still counts.
    billing === "on" ||
    billing === "reported_limited" ||
    matchingLimit(previewLimits, { accountIdentityDigest: boundKey, allowanceKey: model }) ||
    member?.allowance.status === "blocked" ||
    (observedAccount?.evidence?.zeroAllowance ?? observedAccount?.allowance)?.status === "blocked"
  )
    return true;

  const drop = observed.candidateDrops.find((row) => row.instanceId === instanceId)?.reason;
  if (drop !== undefined) {
    return drop === "settingsOverride" || drop === "modelUnsupported" || drop === "modeUnsupported"
      ? true
      : undefined;
  }
  const bound = observed.members.find((candidate) => candidate.instanceId === instanceId);
  // Without its full local record, the launcher cannot prove the key the thread was bound to.
  if (
    bound &&
    bound.bindingDigest !== savedKey &&
    !namesAccount(observed.links, savedKey, bound.bindingDigest)
  )
    return true;
  // A paid-on account returned above. A failed usage read also blocks new
  // launches, but says nothing about a running worker.
  if (evaluation.billingDrops.has(instanceId)) return undefined;
  // An alias can supply allowance for selection, but cannot complete the
  // running instance's missing probe. Only a verified winner settles identity.
  if (
    !bound ||
    bound.allowance.status === "unknown" ||
    !member ||
    member.allowance.status === "unknown"
  )
    return undefined;
  const winner = evaluation.decision;
  if ("instanceId" in winner && winner.allowanceVerified) {
    const selected = evaluation.launchCandidates.find(
      (candidate) => candidate.instanceId === winner.instanceId,
    );
    if (selected?.accountIdentityDigest !== undefined)
      return selected.accountIdentityDigest !== boundKey;
  }
  return (
    stored !== undefined &&
    (stored.policyRevision !== provenance.policyRevision ||
      stored.familyEpoch !== provenance.familyEpoch)
  );
}

const make = Effect.gen(function* () {
  const store = yield* RoutingPolicyStore;
  const sql = yield* SqlClient.SqlClient;
  const bindings = makeAccountBindingStore(sql, makeJonesTablePresence(sql));
  const registry = yield* ProviderInstanceRegistry;
  const probeContext = yield* Effect.context<
    Effect.Services<ReturnType<typeof previewRoutingPolicy>> | RoutingPolicyStore
  >();

  const epochSummary = (
    family: AutoRoutingFamily,
    policy: FamilyRoutingPolicy | undefined,
    now: number,
  ) => {
    const rule = policy && activeRoutingRule(policy, now);
    return {
      family,
      epoch: policy?.epoch ?? 0,
      activeRule: rule ? { id: rule.id, label: rule.label } : null,
    };
  };

  const status = Effect.fn("AccountRoutingControl.read")(function* (family: AutoRoutingFamily) {
    const now = yield* Clock.currentTimeMillis;
    const saved = yield* store
      .read(ProviderDriverKind.make(family), now)
      .pipe(Effect.mapError(fromStore));
    return {
      ...epochSummary(family, saved?.policy, now),
      revision: saved?.policy.revision ?? 0,
      policy: saved?.policy ?? null,
      latches: saved?.latches ?? [],
    };
  });

  const epochs = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(AutoRoutingFamily.literals, (family) =>
      store.readEpoch(ProviderDriverKind.make(family), now).pipe(
        Effect.map((policy) => epochSummary(family, policy, now)),
        Effect.mapError(fromStore),
      ),
    );
  });

  const preview = Effect.fn("AccountRoutingControl.preview")(function* (
    input: AccountRoutingPreviewInput,
  ) {
    const { projectId, runtimeMode = "approval-required", interactionMode, ...selection } = input;
    const { evaluation, provenance, observed, previewPolicy } = yield* previewRoutingPolicy({
      projectId,
      modelSelection: selection,
      runtimeMode,
      ...(interactionMode === undefined ? {} : { interactionMode }),
    }).pipe(
      Effect.provide(probeContext),
      Effect.mapError(
        (cause) =>
          new AccountRoutingControlError({
            code:
              cause.code === "verification_unavailable"
                ? "verification_unavailable"
                : "invalid_request",
            message: cause.message,
          }),
      ),
    );
    const winner = evaluation.decision;
    const decision =
      observed.deadlineReached && "instanceId" in winner && !winner.allowanceVerified
        ? { reason: "noAllowance" as const, nextReset: null }
        : winner;
    const exclusions = new Set(previewPolicy?.exclude);
    const considered = new Map(
      evaluation.launchCandidates.map((candidate) => [candidate.accountIdentityDigest, candidate]),
    );
    const candidates = observed.accounts.map(({ instanceId, digest }) => {
      const member = considered.get(digest);
      const reason = ((): PreviewCandidate["reason"] => {
        if ("instanceId" in decision && decision.instanceId === instanceId)
          return decision.allowanceVerified ? "selected" : "selectedUnverified";
        if (exclusions.has(digest)) return "excluded";
        if (!("instanceId" in decision) && decision.reason === "ruleComplete")
          return "ruleComplete";
        if (provenance.phaseIndex !== null && !evaluation.preferredAccounts.includes(digest))
          return "outsidePhase";
        if (!member || member.allowance.status === "unknown") return "unverified";
        if (member.instanceId !== instanceId) return "alias";
        return member.allowance.status === "blocked" ? "noAllowance" : "available";
      })();
      return { instanceId, accountKey: digest, reason };
    });
    const candidateDrops = observed.candidateDrops
      .concat(
        Array.from(evaluation.billingDrops, ([instanceId, reason]) => ({ instanceId, reason })),
      )
      .map(candidateDrop);
    return {
      ...provenance,
      ...(observed.family === "claudeAgent"
        ? {
            // Clients that predate `decision` read these two fields. Neither may ask for an
            // attestation, which this server never needs.
            billingSafety: evaluation.billingSafety.map((row) => ({
              ...row,
              status: row.decision === "reported_off" ? ("verified_off" as const) : row.status,
              attestationAllowed: false,
            })),
          }
        : {}),
      ...(candidateDrops.length > 0 ? { candidateDrops } : {}),
      preferredAccounts: evaluation.preferredAccounts,
      candidates,
      ...("instanceId" in decision
        ? {
            eligible: true,
            selectedInstanceId: decision.instanceId,
            reason: "selected",
            nextReset: null,
          }
        : {
            eligible: false,
            selectedInstanceId: null,
            reason: decision.reason,
            nextReset: decision.nextReset,
          }),
    } satisfies typeof AccountRoutingPreview.Type;
  });

  const rearm = Effect.fn("AccountRoutingControl.rearm")(
    function* (input: typeof AccountRoutingRearmInput.Type) {
      return yield* store
        .rearm(
          ProviderDriverKind.make(input.family),
          input.ruleId,
          input.expectedRevision,
          yield* Clock.currentTimeMillis,
        )
        .pipe(Effect.mapError(fromStore), Effect.andThen(status(input.family)));
    },
    sql.withTransaction,
    Effect.mapError(fromStore),
  );

  const resolveAliases = Effect.fn("AccountRoutingControl.resolveAliases")(function* (
    input: AccountRoutingUpdateInput,
    previous: FamilyRoutingPolicy | undefined,
  ) {
    const instances = (yield* registry.listInstances).filter(
      (instance) => instance.driverKind === input.family,
    );
    const ids = instances.map(({ instanceId }) => instanceId);
    const bound = yield* bindings.listAccountKeys(ids).pipe(Effect.mapError(unavailable));
    const live =
      input.context === undefined
        ? []
        : (yield* observeRoutingAccounts({
            projectId: input.context.projectId,
            modelSelection: { family: input.family, model: input.context.model },
            runtimeMode: input.context.runtimeMode ?? "approval-required",
          }).pipe(Effect.provide(probeContext), Effect.mapError(unavailable))).accounts;
    const liveIds = new Set(live.map(({ instanceId }) => instanceId));
    const accounts = [...live, ...bound.filter(({ instanceId }) => !liveIds.has(instanceId))];
    const labels = new Map(
      yield* Effect.forEach(instances, (instance) =>
        instance.snapshot.getSnapshot.pipe(
          Effect.map((snapshot) => [instance.instanceId, snapshot.displayName] as const),
        ),
      ),
    );
    const aliases = new Map<string, Set<string>>();
    const add = (alias: string, digest: string) => {
      const keys = aliases.get(alias) ?? new Set();
      keys.add(digest);
      aliases.set(alias, keys);
    };
    for (const { instanceId, digest } of accounts) {
      add(digest, digest);
      add(instanceId, digest);
      const label = labels.get(instanceId);
      if (label !== undefined) add(label, digest);
    }
    // A saved rule may contain an identity whose instance has since been disabled or removed.
    for (const key of [
      ...(previous?.exclude ?? []),
      ...(previous?.rules.flatMap(({ phases }) => phases.flatMap(({ accounts }) => accounts)) ??
        []),
    ])
      add(key, key);
    return (alias: string) => {
      const keys = aliases.get(alias);
      const key = keys?.size === 1 ? [...keys][0] : undefined;
      return key === undefined
        ? Effect.fail(
            invalid(
              `Account "${alias}" is unknown or ambiguous. Use a verified provider instance ID or account key.`,
            ),
          )
        : Effect.succeed(key);
    };
  });

  const update = Effect.fn("AccountRoutingControl.update")(function* (
    input: AccountRoutingUpdateInput,
  ) {
    const { action, family, expectedRevision } = input;
    if (action.type === "rearm")
      return yield* rearm({ family, ruleId: action.ruleId, expectedRevision });
    const driver = ProviderDriverKind.make(family);
    const previous = (yield* store.peek(driver).pipe(Effect.mapError(fromStore)))?.policy;
    const revision = previous?.revision ?? 0;
    if (revision !== expectedRevision) return yield* conflict(revision);
    let agentPins = previous?.agentPins ?? "honor";
    let exclude = previous?.exclude ?? [];
    let rules = previous?.rules ?? [];
    let billingSafetyAttestations = previous?.billingSafetyAttestations;
    let issuedAt: number | undefined;
    if (action.type === "attest" || action.type === "revokeAttestation") {
      if (family !== "claudeAgent") return yield* invalid("Billing attestations require Claude.");
      const remaining = (billingSafetyAttestations ?? []).filter(
        ({ accountKey }) => accountKey !== action.accountKey,
      );
      billingSafetyAttestations = remaining;
      if (action.type === "attest") {
        if (!input.context)
          return yield* invalid("Attestation requires a project and model to verify the account.");
        const observed = yield* observeRoutingAccounts({
          projectId: input.context.projectId,
          modelSelection: { family, model: input.context.model },
          runtimeMode: input.context.runtimeMode ?? "approval-required",
        }).pipe(Effect.provide(probeContext), Effect.mapError(unavailable));
        const now = yield* Clock.currentTimeMillis;
        issuedAt = now;
        const { billingObservations, links } = observed;
        const reported = yield* store.billing
          .read(now, links, billingAnswers(links, liveBilling(billingObservations, now)))
          .pipe(Effect.mapError(unavailable));
        const billing = billingSnapshot(billingObservations, now, reported, links);
        if (
          observed.deadlineReached ||
          !billing.some(
            (row) =>
              row.accountKey === action.accountKey && !row.paidOnVeto && row.attestationAllowed,
          )
        )
          return yield* invalid(
            "Attestation requires a verified Claude account that explicitly reports usage unavailable.",
          );
        billingSafetyAttestations = [
          ...remaining,
          {
            accountKey: action.accountKey,
            paidSafety: "owner_attested_off",
            issuedAt: DateTime.formatIso(DateTime.makeUnsafe(issuedAt)),
            expiresAt: action.expiresAt,
          },
        ];
      }
    } else if (action.type === "off") {
      rules = rules.map((rule) => ({ ...rule, enabled: false }));
    } else {
      const resolve = yield* resolveAliases(input, previous);
      const phases = (input: FamilyRoutingPolicy["rules"][number]["phases"]) =>
        Effect.forEach(input, (phase) =>
          Effect.forEach(phase.accounts, resolve).pipe(
            Effect.map((accounts) => ({ ...phase, accounts })),
          ),
        );
      switch (action.type) {
        case "replace":
          agentPins = action.agentPins;
          exclude = yield* Effect.forEach(action.exclude, resolve);
          rules = yield* Effect.forEach(action.rules, (rule) =>
            phases(rule.phases).pipe(Effect.map((phases) => ({ ...rule, phases }))),
          );
          break;
        case "exclude":
          exclude = yield* Effect.forEach(action.accounts, resolve);
          break;
        case "burn":
        case "phases": {
          const activePhases = yield* phases(
            action.type === "phases"
              ? action.phases
              : [
                  {
                    id: "burn",
                    accounts: [action.account],
                    strategy: "ordered",
                    drainTo: "zero",
                    until: "allHitWeeklyZero",
                    whenStalled: "wait",
                  },
                ],
          );
          rules = [
            {
              id: `rule-${revision + 1}`,
              label: action.label,
              enabled: true,
              ...(action.expiresAt === undefined ? {} : { expiresAt: action.expiresAt }),
              phases: activePhases,
              onComplete: action.onComplete ?? "baseline",
            },
            ...rules.map((rule) => ({ ...rule, enabled: false })),
          ];
          break;
        }
      }
    }
    return yield* store
      .save(
        {
          schemaVersion: 1,
          family: driver,
          agentPins,
          exclude,
          rules,
          ...(billingSafetyAttestations === undefined ? {} : { billingSafetyAttestations }),
        },
        expectedRevision,
        issuedAt ?? (yield* Clock.currentTimeMillis),
      )
      .pipe(Effect.andThen(status(family)), sql.withTransaction, Effect.mapError(fromStore));
  });

  const advisory = Effect.fn("AccountRoutingControl.advisory")(function* (thread: {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly worktreePath: string | null;
  }) {
    const boundKey = yield* bindings.read(thread.id, thread.modelSelection.instanceId);
    if (boundKey === undefined) return {};
    const provenance = yield* bindings.readProvenance(thread.id);
    const result = yield* previewRoutingPolicy({
      projectId: thread.projectId,
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      ...(thread.worktreePath === null ? {} : { cwd: thread.worktreePath }),
    }).pipe(Effect.provide(probeContext), Effect.option);
    const routingStale =
      result._tag === "None"
        ? undefined
        : boundAccountStaleness(result.value, boundKey, thread.modelSelection, provenance);
    return {
      ...(provenance === undefined ? {} : { accountRoutingProvenance: provenance }),
      ...(routingStale === undefined ? {} : { routingStale }),
    };
  });

  return { status, epochs, preview, update, rearm, advisory };
});

export class AccountRoutingControlService extends Context.Service<
  AccountRoutingControlService,
  Effect.Success<typeof make>
>()("t3/jones/accountRouting/AccountRoutingControlService") {}

export const layer = Layer.effect(AccountRoutingControlService, make);

export const unavailableAccountRoutingControl = unavailable;

export const supportedAgentRoutingFamily = Schema.is(AutoRoutingFamily);

export const shouldRerouteAgentPin = Effect.fn("AccountRouting.shouldRerouteAgentPin")(function* (
  family: string | undefined,
) {
  if (!supportedAgentRoutingFamily(family)) return false;
  const store = yield* Effect.serviceOption(RoutingPolicyStore);
  if (store._tag === "None") return false;
  const saved = yield* store.value
    .peek(ProviderDriverKind.make(family))
    .pipe(Effect.mapError(fromStore));
  const now = yield* Clock.currentTimeMillis;
  return reroutesAgentPins(saved?.policy, now);
});
