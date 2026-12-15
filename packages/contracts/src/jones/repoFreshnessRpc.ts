import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  RepoFreshnessHealthActionInput,
  RepoFreshnessHealthSnapshot,
  RepoFreshnessInput,
  RepoFreshnessRefreshResult,
  RepoFreshnessStatus,
  RepoFreshnessUnavailableError,
} from "./repoFreshness.ts";

const error = Schema.Union([RepoFreshnessUnavailableError, EnvironmentAuthorizationError]);

export const GetRepoFreshnessRpc = Rpc.make("vcs.getRepoFreshness", {
  payload: RepoFreshnessInput,
  success: RepoFreshnessStatus,
  error,
});

export const RefreshRepoFreshnessRpc = Rpc.make("vcs.refreshRepoFreshness", {
  payload: RepoFreshnessInput,
  success: RepoFreshnessRefreshResult,
  error,
});

export const SubscribeRepoFreshnessHealthRpc = Rpc.make("vcs.subscribeRepoFreshnessHealth", {
  payload: Schema.Struct({}),
  success: RepoFreshnessHealthSnapshot,
  stream: true,
  error,
});

export const CheckRepoFreshnessHealthRpc = Rpc.make("vcs.checkRepoFreshnessHealth", {
  payload: RepoFreshnessHealthActionInput,
  success: RepoFreshnessRefreshResult,
  error,
});
