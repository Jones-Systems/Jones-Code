import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { HomebrewOwnership } from "../maintenanceResolver.ts";

const DEFAULT_API_DOMAIN = "https://formulae.brew.sh/api";
const LATEST_VERSION_TIMEOUT_MS = 4_000;

const FormulaInfo = Schema.Struct({
  tap: Schema.optional(Schema.Unknown),
  versions: Schema.optional(Schema.Struct({ stable: Schema.optional(Schema.String) })),
});
const CaskInfo = Schema.Struct({
  tap: Schema.optional(Schema.Unknown),
  version: Schema.optional(Schema.String),
});
const decodeLocalInfo = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      formulae: Schema.optional(Schema.Array(FormulaInfo)),
      casks: Schema.optional(Schema.Array(CaskInfo)),
    }),
  ),
);

function caskVersion(version: string | undefined) {
  return version?.split(",", 1)[0];
}

function normalizeVersion(raw: string | undefined): string | null {
  const version = raw?.trim();
  return version && version !== "latest" ? version : null;
}

export function parseHomebrewInfo(infoJson: string, kind: HomebrewOwnership["kind"]) {
  const info = Option.getOrNull(decodeLocalInfo(infoJson));
  const formula = info?.formulae?.[0];
  const cask = info?.casks?.[0];
  const raw = kind === "cask" ? caskVersion(cask?.version) : formula?.versions?.stable;
  const tap = kind === "cask" ? cask?.tap : formula?.tap;
  return {
    version: normalizeVersion(raw),
    tap: typeof tap === "string" ? tap : null,
    isUnversionedLatest: raw?.trim() === "latest",
  };
}

export const makeHomebrewLiveVersionLookup = Effect.fn("makeHomebrewLiveVersionLookup")(
  function* (input: {
    readonly ownership: HomebrewOwnership;
    readonly env: NodeJS.ProcessEnv;
    readonly readLocalInfo: Effect.Effect<string | null>;
  }) {
    const output = yield* input.readLocalInfo;
    if (!output) return null;
    const { kind, name } = input.ownership;
    const local = parseHomebrewInfo(output, kind);
    const environment = {
      ...stripAppImageRuntimeEnv(yield* HostProcess.Environment),
      ...input.env,
    };
    if (
      local.tap !== (kind === "cask" ? "homebrew/cask" : "homebrew/core") ||
      local.isUnversionedLatest ||
      environment.HOMEBREW_NO_INSTALL_FROM_API?.trim() ||
      (environment.HOMEBREW_NO_AUTO_UPDATE?.trim() &&
        !environment.HOMEBREW_FORCE_API_AUTO_UPDATE?.trim())
    ) {
      return local.version;
    }

    const domain = URL.parse(environment.HOMEBREW_API_DOMAIN?.trim() || DEFAULT_API_DOMAIN);
    if (!domain || (domain.protocol !== "http:" && domain.protocol !== "https:")) {
      return local.version;
    }
    if (domain.search || domain.hash) return local.version;
    domain.pathname = `${domain.pathname.replace(/\/+$/, "")}/${kind}/${encodeURIComponent(name)}.json`;
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(domain.href).pipe(
      HttpClientRequest.setHeader("accept", "application/json"),
    );
    const response = client
      .execute(request)
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const readVersion =
      kind === "cask"
        ? response.pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(CaskInfo)),
            Effect.map((info) => caskVersion(info.version)),
          )
        : response.pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(FormulaInfo)),
            Effect.map((info) => info.versions?.stable),
          );
    // Bound both the request and body read so a stalled API leaves the local answer usable.
    const live = yield* readVersion.pipe(
      Effect.timeoutOption(LATEST_VERSION_TIMEOUT_MS),
      Effect.orElseSucceed(() => Option.none()),
    );
    return normalizeVersion(Option.getOrUndefined(live)) ?? local.version;
  },
);

export function applyHomebrewUpgradeRefreshEnv(environment: NodeJS.ProcessEnv): void {
  if (
    environment.HOMEBREW_API_AUTO_UPDATE_SECS === undefined &&
    !environment.HOMEBREW_NO_AUTO_UPDATE?.trim()
  ) {
    // Let Homebrew revalidate its API cache with its saved ETag on upgrade.
    environment.HOMEBREW_API_AUTO_UPDATE_SECS = "0";
  }
}
