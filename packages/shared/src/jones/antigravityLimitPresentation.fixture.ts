import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

export const limitPresentationNow = Date.parse("2026-09-03T12:00:00.000Z");

export function antigravityLimitPresentations() {
  return new Map(
    ["MacBook", "Test Server", "VPS"].map((label, index) => {
      const checkedAt = `2026-09-03T11:0${index}:00.000Z`;
      const base = {
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        checkedAt,
        auth: { status: "authenticated" },
        models: [],
        slashCommands: [],
        skills: [],
      } as const;
      const session = {
        kind: "session",
        windowDurationMins: 300,
        resetsAt: "2026-09-03T14:00:00.000Z",
      } as const;
      const weekly = {
        kind: "weekly",
        windowDurationMins: 10080,
        resetsAt: "2026-09-06T12:00:00.000Z",
      } as const;
      const providers: ServerProvider[] = [
        {
          ...base,
          driver: ProviderDriverKind.make("antigravity"),
          instanceId: ProviderInstanceId.make("agy"),
          displayName: "Google account fixture",
          usageLimits: {
            checkedAt,
            credentialFingerprint: "antigravity:v1:shared-fixture",
            windows: [
              { ...session, id: "gemini-5h", label: "Gemini · 5-hour", usedPercent: 58 + index },
              { ...weekly, id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 10 },
              { ...session, id: "3p-5h", label: "Claude and GPT · 5-hour", usedPercent: 35 },
              { ...weekly, id: "3p-weekly", label: "Claude and GPT · Weekly", usedPercent: 43 },
            ],
          },
        },
        {
          ...base,
          driver: ProviderDriverKind.make("codex"),
          instanceId: ProviderInstanceId.make("codex"),
          displayName: `Codex fixture ${index + 1}`,
          auth: { status: "authenticated", email: `codex-${index}@example.test` },
          usageLimits: {
            checkedAt,
            windows: [{ ...session, id: "primary", label: "Codex session", usedPercent: 25 }],
          },
        },
      ];
      return [
        EnvironmentId.make(`fixture-${index}`),
        {
          entry: { target: { label } },
          serverConfig: { providers },
        },
      ] as const;
    }),
  );
}
