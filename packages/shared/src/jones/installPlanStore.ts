// oxlint-disable effecttsgo/node-builtin-import -- Durable native plan CAS storage, outside rollback-restored profile data.
// The desktop coordinator and the headless `t3 jones install closeout` share this journal.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import {
  JonesInstallPlan,
  JonesInstallPlanCommandReceipt,
  JonesPendingMigration,
  JONES_INSTALL_PLAN_HISTORY_LIMIT,
  JONES_INSTALL_PLAN_COMMAND_LIMIT,
  type JonesInstallPlanState,
} from "@t3tools/contracts/jones/installPlan";
import {
  JonesOperationId,
  JonesOperationReceipt,
  JonesSourceSha,
} from "@t3tools/contracts/jones/jonesOperations";
import {
  ownedDirectory,
  readPrivateJson,
  replacePrivateJson,
  withPrivateJournalLock,
} from "./privateJournal.ts";

const PLAN_BYTES = 1024 * 1024;
// The recovery document can fit all 512 V1 operations after adding bounded receipts,
// recovery fields and repeated identities. New admissions use a much smaller budget.
const RECOVERY_DOCUMENT_BYTES = 20 * 1024 * 1024;
// Keep replay identities and publication dispositions even after old plan detail ages out.
export const MAX_PLAN_DISPOSITIONS = 2048;
const slots = {
  current: Schema.NullOr(JonesInstallPlan),
  last: Schema.NullOr(JonesInstallPlan),
  pendingMigration: Schema.optionalKey(JonesPendingMigration),
};
const Commands = Schema.Array(
  Schema.Struct({
    body: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
    receipt: JonesInstallPlanCommandReceipt,
    orphanReceipt: Schema.optionalKey(JonesOperationReceipt),
  }),
);
const LegacyDocument = Schema.Struct({
  schema: Schema.Literal(1),
  ...slots,
  commands: Schema.optionalKey(Commands.check(Schema.isMaxLength(64))),
});
const RecoveryDocument = Schema.Struct({
  schema: Schema.Literals([2, 3]),
  ...slots,
  documentRevision: Schema.Int.check(Schema.isGreaterThan(0)),
  older: Schema.Array(JonesInstallPlan).check(
    Schema.isMaxLength(JONES_INSTALL_PLAN_HISTORY_LIMIT - 1),
  ),
  commands: Schema.optionalKey(
    Commands.check(Schema.isMaxLength(JONES_INSTALL_PLAN_COMMAND_LIMIT)),
  ),
});
const Document = Schema.Union([LegacyDocument, RecoveryDocument]);
const Dispositions = Schema.Struct({
  schema: Schema.Literal(1),
  targets: Schema.Array(
    Schema.Struct({
      targetSource: JonesSourceSha,
      targetTree: JonesSourceSha,
      planId: JonesOperationId,
      createdAt: Schema.String,
      laptopStopped: Schema.optionalKey(Schema.Boolean),
      // A verified manual install recorded by closeout. It is bookkeeping, not plan management,
      // so it does not withhold follower publication. Older readers conservatively withhold.
      verifiedManualInstall: Schema.optionalKey(Schema.Literal(true)),
    }),
  ).check(Schema.isMaxLength(MAX_PLAN_DISPOSITIONS)),
});
export type PlanDocument = typeof Document.Type;
const isDocument = Schema.is(Document);

export const closedPlans = (document: PlanDocument) => [
  ...(document.last === null ? [] : [document.last]),
  ...(document.schema === 1 ? [] : document.older),
];
export const retainedPlans = (document: PlanDocument) => [
  ...(document.current === null ? [] : [document.current]),
  ...closedPlans(document),
];

function requiresV3Schema(document: PlanDocument): boolean {
  return (
    retainedPlans(document).some((plan) =>
      plan.devices.some((device) =>
        device.operations.some(
          ({ request, receipt, unsupportedReceiptVerified }) =>
            unsupportedReceiptVerified === true ||
            (request.kind === "operation-start" && request.input.admission !== undefined) ||
            receipt?.admission !== undefined,
        ),
      ),
    ) ||
    document.commands?.some(({ orphanReceipt }) => orphanReceipt?.admission !== undefined) === true
  );
}

export const isValidInstallPlanDocument = (value: unknown): value is PlanDocument =>
  isDocument(value) &&
  (value.schema === 3 || !requiresV3Schema(value)) &&
  (value.schema === 1 ||
    ((value.last !== null || value.older.length === 0) &&
      new Set(retainedPlans(value).map((plan) => plan.planId)).size ===
        retainedPlans(value).length)) &&
  retainedPlans(value).every(
    (plan) =>
      plan?.laptop.gatePause !== true ||
      (plan.laptop.gate !== undefined && plan.laptop.gateClosed?.reason === "blocked"),
  ) &&
  new Set(value.commands?.map((entry) => entry.receipt.command.commandId)).size ===
    (value.commands?.length ?? 0) &&
  (value.commands ?? []).every(
    ({ body, receipt, orphanReceipt }) =>
      (receipt.bodyHash === undefined || receipt.bodyHash === body) &&
      (orphanReceipt === undefined ||
        (value.schema !== 1 &&
          receipt.outcome === "terminal" &&
          receipt.requestType === "claim" &&
          receipt.operationId === orphanReceipt.operationId &&
          receipt.command.environmentId === orphanReceipt.environmentId &&
          receipt.planId === orphanReceipt.correlation?.planId)),
  );
export type PlanDispositions = typeof Dispositions.Type;
export interface PlanSnapshot {
  readonly document: PlanDocument;
  readonly dispositions: PlanDispositions;
  readonly readOnly?: JonesInstallPlanState["readOnly"];
}
export interface InstallPlanStore {
  readonly transact: <T>(
    work: (snapshot: PlanSnapshot) => Promise<{
      readonly document: PlanDocument;
      readonly dispositions: PlanDispositions;
      readonly result: T;
    }>,
  ) => Promise<T>;
}
// oxlint-disable-next-line effecttsgo/extends-native-error -- Jones boundary error with an established instanceof and field contract; migrating it is outside this upstream sync.
export class PlanStorageError extends Error {
  readonly code: "bounds" | "storage";
  constructor(code: "bounds" | "storage", message: string) {
    super(message);
    this.code = code;
  }
}
const empty = (): PlanSnapshot => ({
  document: { schema: 1, current: null, last: null },
  dispositions: { schema: 1, targets: [] },
});
const schemaAbove = (value: unknown, supported: number) =>
  typeof value === "object" &&
  value !== null &&
  "schema" in value &&
  typeof value.schema === "number" &&
  value.schema > supported;

const isDispositions = Schema.is(Dispositions);

async function readDocument(file: string): Promise<unknown> {
  try {
    return await readPrivateJson(file, PLAN_BYTES);
  } catch (cause) {
    const larger = await readPrivateJson(file, RECOVERY_DOCUMENT_BYTES);
    if (!schemaAbove(larger, 1)) throw cause;
    return larger;
  }
}

/** `<home>/runtime/jones-install-plan/desktop-<sha256(profile)>`, one journal per desktop profile. */
function installPlanJournalDirectory(home: string, profile: string | undefined): string {
  return NodePath.join(
    home,
    "runtime",
    "jones-install-plan",
    `desktop-${NodeCrypto.createHash("sha256")
      .update(profile ?? "")
      .digest("hex")}`,
  );
}

export type PlanDocumentReading =
  | { readonly kind: "absent" }
  | { readonly kind: "document"; readonly document: PlanDocument }
  | { readonly kind: "unreadable"; readonly message: string };

/**
 * Reads the plan document without taking the journal lock or creating anything. Writers replace
 * the file atomically, so a read sees one complete revision. Used by read-only diagnostics.
 */
export async function readInstallPlanDocument(options: {
  readonly home: string;
  readonly profile: string | undefined;
}): Promise<PlanDocumentReading> {
  const directory = installPlanJournalDirectory(options.home, options.profile);
  let value: unknown;
  try {
    for (const path of [
      NodePath.join(options.home, "runtime"),
      NodePath.dirname(directory),
      directory,
    ]) {
      const stat = await NodeFSP.lstat(path);
      if (
        !stat.isDirectory() ||
        (stat.mode & 0o022) !== 0 ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())
      ) {
        return {
          kind: "unreadable",
          message: "The plan journal directory is not owner-controlled.",
        };
      }
    }
    value = await readDocument(NodePath.join(directory, "plan.json"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", message: "The plan journal is unreadable or not private." };
  }
  if (value === null) return { kind: "absent" };
  if (schemaAbove(value, 3))
    return { kind: "unreadable", message: "A newer desktop owns this plan journal." };
  return isValidInstallPlanDocument(value)
    ? { kind: "document", document: value }
    : { kind: "unreadable", message: "The plan journal is invalid." };
}

export const documentRevision = (document: PlanDocument) =>
  document.schema === 1 ? 0 : document.documentRevision;

const asRecoveryDocument = (document: PlanDocument) =>
  document.schema === 1
    ? { ...document, schema: 2 as const, documentRevision: 0, older: [] }
    : document;

export function commitRevision(previous: PlanDocument, next: PlanDocument): PlanDocument {
  if (next === previous) return previous;
  const recovery = asRecoveryDocument(next);
  // Older readers cannot preserve bound intent or proof of a durable legacy refusal.
  const schema =
    previous.schema === 3 || recovery.schema === 3 || requiresV3Schema(recovery) ? 3 : 2;
  return { ...recovery, schema, documentRevision: documentRevision(previous) + 1 };
}

export function archiveCurrent(document: PlanDocument, closed: JonesInstallPlan): PlanDocument {
  return {
    ...asRecoveryDocument(document),
    current: null,
    last: closed,
    older: closedPlans(document),
  };
}

export function createInstallPlanStore(options: {
  readonly home: string;
  readonly profile: string | undefined;
}): InstallPlanStore {
  const runtime = NodePath.join(options.home, "runtime");
  const directory = installPlanJournalDirectory(options.home, options.profile);
  const parent = NodePath.dirname(directory);
  let queue: Promise<unknown> = Promise.resolve();
  return {
    transact: (work) => {
      const run = async () => {
        await ownedDirectory(runtime, false);
        for (const path of [parent, directory]) await ownedDirectory(path);
        return withPrivateJournalLock(directory, async () => {
          let snapshot = empty();
          let hasDispositions = false;
          try {
            const document = await readDocument(NodePath.join(directory, "plan.json"));
            const dispositions = await readPrivateJson(
              NodePath.join(directory, "dispositions.json"),
              PLAN_BYTES,
            );
            hasDispositions = dispositions !== null;
            if (schemaAbove(document, 3) || schemaAbove(dispositions, 1))
              snapshot = {
                ...snapshot,
                readOnly: {
                  code: "newer-schema",
                  message: "A newer desktop owns this plan. Its files were retained.",
                },
              };
            else if (
              (document !== null && dispositions === null) ||
              (document !== null && !isValidInstallPlanDocument(document)) ||
              (dispositions !== null && !isDispositions(dispositions))
            )
              snapshot = {
                ...snapshot,
                readOnly: {
                  code: "invalid",
                  message: "The plan journal is invalid. Its files were retained.",
                },
              };
            else
              snapshot = {
                document: document === null ? snapshot.document : (document as PlanDocument),
                dispositions:
                  dispositions === null
                    ? snapshot.dispositions
                    : (dispositions as PlanDispositions),
              };
          } catch {
            snapshot = {
              ...snapshot,
              readOnly: {
                code: "invalid",
                message: "The plan journal could not be qualified. Its files were retained.",
              },
            };
          }
          const next = await work(snapshot);
          const changed =
            next.document !== snapshot.document || next.dispositions !== snapshot.dispositions;
          if (snapshot.readOnly !== undefined && changed)
            throw new PlanStorageError("storage", "Read-only plan evidence cannot be replaced.");
          if (!changed) return next.result;
          const limit = next.document.schema === 1 ? PLAN_BYTES : RECOVERY_DOCUMENT_BYTES;
          if (
            (snapshot.document.schema === 3 && next.document.schema !== 3) ||
            !isValidInstallPlanDocument(next.document) ||
            !isDispositions(next.dispositions) ||
            Buffer.byteLength(JSON.stringify(next.document)) + 1 > limit ||
            Buffer.byteLength(JSON.stringify(next.dispositions)) + 1 > PLAN_BYTES
          )
            throw new PlanStorageError("bounds", "The plan reached its retained storage bound.");
          // A crash between these writes conservatively withholds publication of the target.
          if (
            next.dispositions !== snapshot.dispositions ||
            (!hasDispositions && next.document !== snapshot.document)
          )
            await replacePrivateJson(
              NodePath.join(directory, "dispositions.json"),
              next.dispositions,
              PLAN_BYTES,
            );
          if (next.document !== snapshot.document)
            await replacePrivateJson(NodePath.join(directory, "plan.json"), next.document, limit);
          return next.result;
        });
      };
      const result = queue.then(run);
      queue = result.catch(() => undefined);
      return result;
    },
  };
}
