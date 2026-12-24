import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import {
  makeSourceHandoffCustody,
  type LocalSourceTurn,
  type RecordedSource,
  type SourceAttempt,
  type SourceHandoffDispatch,
  type SourceTurn,
} from "./SourceHandoffCustody.ts";

type Custody = Effect.Success<ReturnType<typeof makeSourceHandoffCustody>>;
type AuthoredSummary = NonNullable<Effect.Success<ReturnType<Custody["author"]>>>;
type Author = (
  source: LocalSourceTurn,
  recorded: RecordedSource,
  revalidate: Effect.Effect<boolean>,
  dispatch: SourceHandoffDispatch,
) => Effect.Effect<{
  readonly summary: AuthoredSummary;
  readonly profileCurrent: Effect.Effect<boolean>;
} | null>;

export interface ManagedHandoffAccess {
  readonly http: HttpClient.HttpClient;
  readonly fetch: typeof globalThis.fetch;
  readonly isEnabled: () => boolean;
  readonly withProfileAccess: <A, E>(
    profileKey: string,
    use: (
      credentials: { readonly accessToken: string },
      authorized: () => boolean,
      revisionCurrent?: () => boolean,
    ) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | ProviderSetupError>;
  readonly profileIsCurrent: (profileKey: string) => Effect.Effect<boolean>;
}

export const AuthorManagedHandoff = Symbol("Jones/AuthorManagedHandoff");
export const RetainManagedHandoffSource = Symbol("Jones/RetainManagedHandoffSource");
type RetentionBinding = Pick<
  SourceAttempt,
  "threadId" | "providerThreadId" | "nativeThreadId" | "generation"
>;
export type ManagedHandoffRuntime = ProviderAdapterSessionRuntime & {
  readonly [AuthorManagedHandoff]: Author | undefined;
  readonly [RetainManagedHandoffSource]: (binding: RetentionBinding) => boolean;
};

export function managedHandoffAuthor(runtime: ProviderAdapterSessionRuntime) {
  // The session manager decorates runtimes by spreading them. Keep this capability private
  // to the owning server and retain it on that decorated runtime.
  return (runtime as Partial<ManagedHandoffRuntime>)[AuthorManagedHandoff];
}

export function retainsManagedHandoffSource(
  runtime: ProviderAdapterSessionRuntime,
  binding: RetentionBinding,
) {
  return (
    (runtime as Partial<ManagedHandoffRuntime>)[RetainManagedHandoffSource]?.(binding) === true
  );
}

export const makeManagedSourceHandoffs = (
  access: ManagedHandoffAccess | undefined,
  environmentId: EnvironmentId | undefined,
) => {
  const latest = new Map<string, Custody>();
  return {
    send: Effect.fn("CodexManagedSourceHandoffs.send")(function* (
      source: Omit<SourceAttempt, "environmentId">,
      launchProfileKey: string | undefined,
      sentModel: string | undefined | null,
      isCurrent: () => boolean,
      isIdle: () => boolean,
    ) {
      const { nativeThreadId } = source;
      latest.delete(nativeThreadId);
      if (!access || !environmentId || !launchProfileKey || !sentModel) return undefined;
      const attempt = { ...source, environmentId };
      const custody: Custody = yield* makeSourceHandoffCustody({
        source: attempt,
        launchProfileKey,
        sentModel,
        isCurrent: () =>
          latest.get(nativeThreadId) === custody && access.isEnabled() && isCurrent(),
        isIdle,
        withProfileAccess: access.withProfileAccess,
        profileIsCurrent: access.profileIsCurrent,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, access.http),
        Effect.provideService(FetchHttpClient.Fetch, access.fetch),
      );
      latest.set(nativeThreadId, custody);
      return (turn: Pick<SourceTurn, "providerTurnId" | "nativeTurnId">) => {
        const acknowledged = { ...attempt, ...turn };
        custody.acknowledge(acknowledged);
        return (completed: boolean) => custody.terminal(acknowledged, completed);
      };
    }),
    forget: (nativeThreadId: string) => latest.delete(nativeThreadId),
    clear: () => latest.clear(),
    retains: (binding: RetentionBinding) =>
      latest.get(binding.nativeThreadId)?.retains(binding) === true,
    author:
      !access || !environmentId
        ? undefined
        : (((source, recorded, revalidate, dispatch) =>
            Effect.gen(function* () {
              const custody = latest.get(source.nativeThreadId);
              if (custody === undefined) return null;
              const summary = yield* custody.author(
                { ...source, environmentId },
                recorded,
                revalidate,
                dispatch,
              );
              return summary === null ? null : { summary, profileCurrent: custody.profileCurrent };
            })) satisfies Author),
  };
};
