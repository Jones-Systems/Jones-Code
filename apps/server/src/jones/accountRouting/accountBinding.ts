// oxlint-disable effecttsgo/node-builtin-import -- compares a private digest in native provider callbacks.
import * as NodeCrypto from "node:crypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import type {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { AccountRoutingProvenance } from "@t3tools/contracts/jones/accountRouting";
import type { OrchestrationV2ThreadLaunchInput } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import {
  canonicalLegacyPayload,
  legacyPayloadHash,
} from "../../orchestration-v2/LegacyBootstrap.ts";

export interface AccountBinding {
  readonly instanceId: ProviderInstanceId;
  readonly digest: string;
  readonly provenance?: AccountRoutingProvenance;
}

export interface AccountLaunchAdmission {
  readonly commandId: CommandId;
  readonly binding: AccountBinding;
  readonly workspace?: AutoLaunchWorkspace & { readonly parentWorktreePath?: string | null };
}

export interface AutoLaunchRequest {
  readonly commandId: CommandId;
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | undefined;
  readonly digest: string;
}

export interface AutoLaunchWorkspace {
  readonly projectRoot: string;
  readonly physicalRoot?: string;
  readonly worktreePath: string | null;
}

export const isPhysicalLaunchWorkspaceCurrent = Effect.fn(
  "AccountRouting.isPhysicalLaunchWorkspaceCurrent",
)(function* ({ projectRoot, physicalRoot, worktreePath }: AutoLaunchWorkspace) {
  if (physicalRoot === undefined) return true;
  const check = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return (
      (yield* fs.realPath(projectRoot)) === physicalRoot &&
      (worktreePath === null || (yield* fs.realPath(worktreePath)) === worktreePath)
    );
  }).pipe(Effect.orElseSucceed(() => false));
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  return yield* Option.isSome(fs)
    ? check.pipe(Effect.provideService(FileSystem.FileSystem, fs.value))
    : check.pipe(Effect.provide(NodeFileSystem.layer));
});

export interface AutoLaunchCommit {
  readonly request: AutoLaunchRequest;
  readonly workspace: AutoLaunchWorkspace;
}

export interface AutoLaunchAcceptance {
  readonly sequence: number;
  readonly firstMessage: { readonly messageId: MessageId; readonly runId: RunId } | null;
}

export interface AutoLaunchDecision extends AutoLaunchWorkspace {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId | null;
  readonly digest: string;
  readonly refusal: string | null;
  readonly acceptance?: AutoLaunchAcceptance;
}

export const autoLaunchRequest = (
  input: OrchestrationV2ThreadLaunchInput,
): AutoLaunchRequest | undefined =>
  input.accountRouting === undefined
    ? undefined
    : {
        commandId: input.commandId,
        projectId: input.projectId,
        threadId: input.threadId,
        digest: legacyPayloadHash(
          canonicalLegacyPayload([
            "jones-auto-account-launch-v1",
            { ...input, creationSource: input.creationSource ?? "web" },
          ]),
        ),
      };

export const matchesAutoLaunch = (
  request: AutoLaunchRequest | undefined,
  decision: AutoLaunchDecision,
) =>
  request !== undefined &&
  request.projectId === decision.projectId &&
  request.digest === decision.digest &&
  ((decision.refusal === null && request.threadId === undefined) ||
    (request.threadId ?? null) === decision.threadId);

export const isReservedAutoLaunchCommand = (commandId: CommandId) =>
  /^(server:|jones:|native:|voice-command-|mcp-launch:)/.test(commandId) ||
  commandId.includes(":native:v2:");

export const AutoLaunchIntent = Context.Reference<
  { readonly request: AutoLaunchRequest; readonly workspace?: AutoLaunchWorkspace } | undefined
>("jones/accountRouting/AutoLaunchIntent", { defaultValue: () => undefined });

export const accountIdentityDigest = (family: string, identity: string): string =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(["jones-native-account-v1", family, identity]))
    .digest("hex");

export const AccountLaunchIntent = Context.Reference<AccountLaunchAdmission | undefined>(
  "jones/accountRouting/AccountLaunchIntent",
  { defaultValue: () => undefined },
);

export const AccountLaunchWorkspaceIntent = Context.Reference<
  { readonly commandId: CommandId; readonly workspace: AutoLaunchWorkspace } | undefined
>("jones/accountRouting/AccountLaunchWorkspaceIntent", { defaultValue: () => undefined });

export const withAccountLaunchWorkspace = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  commandId: CommandId,
  workspace: AutoLaunchWorkspace | undefined,
) =>
  workspace === undefined
    ? effect
    : Effect.provideService(effect, AccountLaunchWorkspaceIntent, { commandId, workspace });

export const withAccountLaunchBinding = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  commandId: CommandId,
  binding: AccountBinding | undefined,
  workspace?: AccountLaunchAdmission["workspace"],
) =>
  binding === undefined
    ? effect
    : Effect.provideService(effect, AccountLaunchIntent, {
        commandId,
        binding,
        ...(workspace === undefined ? {} : { workspace }),
      });
