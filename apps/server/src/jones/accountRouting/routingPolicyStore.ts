import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeJonesTablePresence,
  type JonesTablePresence,
} from "../persistence/JonesTablePresence.ts";
import {
  makeAccountLinkStore,
  namesAccount,
  NO_ACCOUNT_LINKS,
  relink,
  relinkPolicy,
  spreadBlocks,
  type AccountLinks,
} from "./accountLinks.ts";
import { billingAnswers, makeClaudeBillingStore } from "./claudeBilling.ts";
import { makeReactiveLimitStore, reconciledLimits } from "./reactiveAccountLimits.ts";
import type { FamilyRoutingTraits } from "./policy.ts";
import {
  activeRoutingRule,
  evaluateRoutingPolicy,
  FamilyRoutingPolicy,
  liveBilling,
  PhaseLatchReason,
  reroutesAgentPins,
  validateRoutingPolicy,
  type AccountRoutingRule,
  type PhaseAccountLatch,
  type RoutingCandidate,
  type BillingObservation,
} from "./routingPolicy.ts";

export class RoutingPolicyRevisionConflict extends Schema.TaggedError<
  RoutingPolicyRevisionConflict,
  { readonly brand: unique symbol }
>()("RoutingPolicyRevisionConflict", {
  expectedRevision: Schema.Int,
  actualRevision: Schema.Int,
}) {}

export class InvalidRoutingPolicy extends Schema.TaggedError<
  InvalidRoutingPolicy,
  { readonly brand: unique symbol }
>()("InvalidRoutingPolicy", { message: Schema.String }) {}

const PolicyJson = Schema.fromJsonString(FamilyRoutingPolicy);
const decodePolicyEdit = Schema.decodeEffect(FamilyRoutingPolicy);
const decodePolicy = Schema.decodeEffect(PolicyJson);
const encodePolicy = Schema.encodeEffect(PolicyJson);
const LatchEvidenceJson = Schema.fromJsonString(
  Schema.Struct({
    reason: PhaseLatchReason,
    observedAt: Schema.Number,
    scope: Schema.Literals(["weekly", "account"]),
    usedPercent: Schema.Number,
    durationMs: Schema.Number,
    resetsAt: Schema.Number,
  }),
);
const decodeLatchEvidence = Schema.decodeEffect(LatchEvidenceJson);
const encodeLatchEvidence = Schema.encodeEffect(LatchEvidenceJson);

type PolicyEdit = Omit<FamilyRoutingPolicy, "revision" | "epoch" | "updatedAt">;
interface PolicyRow {
  readonly policy_json: string;
  readonly active_rule_id: string | null;
}
interface LatchRow {
  readonly rule_id: string;
  readonly phase_index: number;
  readonly account_key: string;
  readonly hit_at: string;
  readonly evidence_json: string;
}

function samePhaseProgress(previous: AccountRoutingRule, next: AccountRoutingRule): boolean {
  return (
    previous.phases.length === next.phases.length &&
    previous.phases.every((phase, index) => {
      const other = next.phases[index];
      return (
        other?.id === phase.id &&
        other.until === phase.until &&
        other.accounts.length === phase.accounts.length &&
        other.accounts.every((account) => phase.accounts.includes(account))
      );
    })
  );
}

export const makeRoutingPolicyStore = (sql: SqlClient.SqlClient, tables: JonesTablePresence) => {
  const limits = makeReactiveLimitStore(sql, tables);
  const billing = makeClaudeBillingStore(sql, tables);
  const links = makeAccountLinkStore(sql, tables);
  const available = tables("jones_account_routing_policies");

  const readPolicy = Effect.fn("RoutingPolicyStore.readPolicy")(function* (
    family: ProviderDriverKind,
  ) {
    const [row] = yield* sql<PolicyRow>`SELECT policy_json, active_rule_id
      FROM jones_account_routing_policies WHERE family = ${family}`;
    if (!row) return undefined;
    const policy = yield* decodePolicy(row.policy_json);
    const invalid = validateRoutingPolicy(policy);
    if (invalid) return yield* new InvalidRoutingPolicy({ message: invalid });
    if (policy.family !== family)
      return yield* new InvalidRoutingPolicy({
        message: "Stored policy belongs to another family.",
      });
    return { policy, activeRuleId: row.active_rule_id };
  });

  const readLatches = Effect.fn("RoutingPolicyStore.readLatches")(function* (
    family: ProviderDriverKind,
  ) {
    const rows =
      yield* sql<LatchRow>`SELECT rule_id, phase_index, account_key, hit_at, evidence_json
      FROM jones_account_routing_latches WHERE family = ${family}
      ORDER BY rule_id, phase_index, account_key`;
    return yield* Effect.forEach(
      rows,
      Effect.fnUntraced(function* (row): Effect.fn.Return<PhaseAccountLatch, Schema.SchemaError> {
        const { reason, resetsAt } = yield* decodeLatchEvidence(row.evidence_json);
        return {
          ruleId: row.rule_id,
          phaseIndex: row.phase_index,
          accountKey: row.account_key,
          hitAt: row.hit_at,
          reason,
          resetsAt,
        };
      }),
    );
  });

  const writePolicy = Effect.fn("RoutingPolicyStore.writePolicy")(function* (
    policy: FamilyRoutingPolicy,
    activeRuleId: string | null,
  ) {
    const json = yield* encodePolicy(policy);
    yield* sql`INSERT INTO jones_account_routing_policies (family, revision, epoch, policy_json, updated_at, active_rule_id)
      VALUES (${policy.family}, ${policy.revision}, ${policy.epoch}, ${json},
        ${policy.updatedAt}, ${activeRuleId})
      ON CONFLICT(family) DO UPDATE SET revision = excluded.revision, epoch = excluded.epoch,
        policy_json = excluded.policy_json, updated_at = excluded.updated_at,
        active_rule_id = excluded.active_rule_id`;
  });

  const clearRule = (family: ProviderDriverKind, ruleId: string) =>
    sql`DELETE FROM jones_account_routing_latches WHERE family = ${family} AND rule_id = ${ruleId}`;

  const readForEdit = Effect.fn("RoutingPolicyStore.readForEdit")(function* (
    family: ProviderDriverKind,
    expectedRevision: number,
  ) {
    if (!(yield* available))
      return yield* new InvalidRoutingPolicy({ message: "Routing policy storage is unavailable." });
    const saved = yield* readPolicy(family);
    const actualRevision = saved?.policy.revision ?? 0;
    if (actualRevision !== expectedRevision)
      return yield* new RoutingPolicyRevisionConflict({ expectedRevision, actualRevision });
    return saved?.policy;
  });

  const save = Effect.fn("RoutingPolicyStore.save")(function* (
    edit: PolicyEdit,
    expectedRevision: number,
    now: number,
  ) {
    const previous = yield* readForEdit(edit.family, expectedRevision);
    const policy = yield* decodePolicyEdit({
      ...edit,
      revision: expectedRevision + 1,
      epoch: (previous?.epoch ?? 0) + 1,
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    });
    const invalid = validateRoutingPolicy(policy);
    if (invalid) return yield* new InvalidRoutingPolicy({ message: invalid });

    for (const rule of previous?.rules ?? []) {
      const replacement = policy.rules.find(({ id }) => id === rule.id);
      if (!replacement || !samePhaseProgress(rule, replacement))
        yield* clearRule(policy.family, rule.id);
    }
    yield* writePolicy(policy, activeRoutingRule(policy, now)?.id ?? null);
    return policy;
  }, sql.withTransaction);

  const rearm = Effect.fn("RoutingPolicyStore.rearm")(function* (
    family: ProviderDriverKind,
    ruleId: string,
    expectedRevision: number,
    now: number,
  ) {
    const previous = yield* readForEdit(family, expectedRevision);
    if (!previous?.rules.some(({ id }) => id === ruleId))
      return yield* new InvalidRoutingPolicy({ message: "Routing rule does not exist." });
    const policy = {
      ...previous,
      revision: previous.revision + 1,
      epoch: previous.epoch + 1,
      updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    };
    yield* clearRule(family, ruleId);
    yield* writePolicy(policy, activeRoutingRule(policy, now)?.id ?? null);
    return policy;
  }, sql.withTransaction);

  const inspectEpoch = Effect.fn("RoutingPolicyStore.inspectEpoch")(function* (
    family: ProviderDriverKind,
    now: number,
  ) {
    if (!(yield* available)) return undefined;
    const saved = yield* readPolicy(family);
    if (!saved) return undefined;
    const activeRuleId = activeRoutingRule(saved.policy, now)?.id ?? null;
    return { policy: saved.policy, activeRuleId, changed: activeRuleId !== saved.activeRuleId };
  });

  const readCurrent = Effect.fn("RoutingPolicyStore.readCurrent")(function* (
    family: ProviderDriverKind,
    now: number,
  ) {
    const current = yield* inspectEpoch(family, now);
    if (!current?.changed) return current?.policy;
    const policy = { ...current.policy, epoch: current.policy.epoch + 1 };
    yield* writePolicy(policy, current.activeRuleId);
    return policy;
  });

  const readEpoch = Effect.fn("RoutingPolicyStore.readEpoch")(function* (
    family: ProviderDriverKind,
    now: number,
  ) {
    const current = yield* inspectEpoch(family, now).pipe(NodeSqliteClient.readOnly);
    if (!current?.changed) return current?.policy;
    // An edit or another reader may have advanced the epoch while we waited for the writer.
    return yield* sql.withTransaction(readCurrent(family, now));
  });

  const read = Effect.fn("RoutingPolicyStore.read")(function* (
    family: ProviderDriverKind,
    now: number,
  ) {
    const policy = yield* readCurrent(family, now);
    return policy === undefined ? undefined : { policy, latches: yield* readLatches(family) };
  }, sql.withTransaction);

  const peek = Effect.fn("RoutingPolicyStore.peek")(
    function* (family: ProviderDriverKind) {
      if (!(yield* available)) return undefined;
      const saved = yield* readPolicy(family);
      if (!saved) return undefined;
      return { policy: saved.policy, latches: yield* readLatches(family) };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
  );

  const evaluate = Effect.fn("RoutingPolicyStore.evaluate")(function* (input: {
    readonly family: ProviderDriverKind;
    readonly traits?: FamilyRoutingTraits;
    readonly billingObservations?: readonly BillingObservation[];
    readonly candidates: ReadonlyArray<RoutingCandidate>;
    /** From an account's earlier key to the current one, which every candidate here already uses. */
    readonly links?: AccountLinks;
    readonly preferredInstanceId?: ProviderInstanceId;
    readonly agentPinHint?: ProviderInstanceId;
  }) {
    const saved = (yield* available) ? yield* readPolicy(input.family) : undefined;
    const now = yield* Clock.currentTimeMillis;
    if (input.agentPinHint !== undefined && !reroutesAgentPins(saved?.policy, now))
      return yield* new InvalidRoutingPolicy({
        message: "The policy now honors the requested account. Retry the launch.",
      });
    const links = input.links ?? NO_ACCOUNT_LINKS;
    const stored = yield* limits.read(input.family, now);
    const activeLimits = (rows: typeof stored) =>
      reconciledLimits(relink(links, rows), input.candidates, now);
    for (const row of stored) if (activeLimits([row]).length === 0) yield* limits.clear(row);
    const answers = billingAnswers(links, liveBilling(input.billingObservations ?? [], now));
    const reportedBilling = input.traits?.requiresPaidSafety
      ? yield* billing.read(now, links, answers)
      : undefined;
    // Read and evaluate under the same transaction as the latch writes so concurrent
    // edits and admissions cannot commit results calculated for a different phase.
    const evaluation = evaluateRoutingPolicy({
      ...input,
      limits: spreadBlocks(links, activeLimits(stored)),
      ...(reportedBilling === undefined ? {} : { reportedBilling }),
      ...(saved
        ? {
            policy: relinkPolicy(links, saved.policy),
            latches: relink(links, yield* readLatches(input.family)),
          }
        : {}),
      now,
    });
    // The check before the prompt reads what is saved, and its launcher may not see this itself.
    for (const [accountKey, checkedOffAt] of answers)
      yield* billing.clear(accountKey, checkedOffAt, links);
    if (!saved) return { ...evaluation, policyRevision: 0, familyEpoch: 0 };
    for (const {
      ruleId,
      phaseIndex,
      accountKey,
      hitAt,
      reason,
      evidence,
    } of evaluation.newLatches) {
      const evidenceJson = yield* encodeLatchEvidence({ reason, ...evidence });
      // Save progress under the key the policy itself uses, which can be the earlier one.
      const phase = saved.policy.rules.find(({ id }) => id === ruleId)?.phases[phaseIndex];
      for (const key of phase?.accounts ?? []) {
        if (!namesAccount(links, key, accountKey)) continue;
        yield* sql`INSERT INTO jones_account_routing_latches
          (family, rule_id, phase_index, account_key, hit_at, evidence_json)
          VALUES (${input.family}, ${ruleId}, ${phaseIndex}, ${key}, ${hitAt},
            ${evidenceJson}) ON CONFLICT DO NOTHING`;
      }
    }
    const epoch =
      saved.policy.epoch +
      Number(evaluation.ruleId !== saved.activeRuleId) +
      Number(evaluation.completedPhase);
    if (epoch !== saved.policy.epoch)
      yield* writePolicy({ ...saved.policy, epoch }, evaluation.ruleId);
    return { ...evaluation, policyRevision: saved.policy.revision, familyEpoch: epoch };
  }, sql.withTransaction);

  return { limits, billing, links, read, readEpoch, peek, save, rearm, evaluate };
};

export class RoutingPolicyStore extends Context.Service<
  RoutingPolicyStore,
  ReturnType<typeof makeRoutingPolicyStore>
>()("t3/jones/accountRouting/routingPolicyStore") {}

export const layer = Layer.effect(
  RoutingPolicyStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return makeRoutingPolicyStore(sql, makeJonesTablePresence(sql));
  }),
);

export const availableRoutingPolicyStore = Effect.serviceOption(SqlClient.SqlClient).pipe(
  Effect.map(Option.map((sql) => makeRoutingPolicyStore(sql, makeJonesTablePresence(sql)))),
  Effect.map(Option.getOrUndefined),
);
