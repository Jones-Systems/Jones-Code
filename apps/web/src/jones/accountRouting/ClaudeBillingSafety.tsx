import type { FamilyRoutingPolicy } from "@t3tools/contracts/jones/accountRouting";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui/button";
import { routingSelectClass } from "./AccountRoutingPolicyEditor";
import { routingLocalTime } from "./AccountRoutingPreviewPanel";
import type { RoutingAction, RoutingPreview } from "./settingsApi";
import type { RoutingAccount } from "./settingsModel";

type Attestations = NonNullable<FamilyRoutingPolicy["billingSafetyAttestations"]>;
const DAY = 86_400_000;

export function ClaudeBillingSafety({
  accounts,
  preview,
  saved,
  canWrite,
  pending,
  onAction,
}: {
  readonly accounts: readonly RoutingAccount[];
  readonly preview: RoutingPreview | undefined;
  readonly saved: Attestations;
  readonly canWrite: boolean;
  readonly pending: boolean;
  readonly onAction: (
    action: Extract<RoutingAction, { type: "attest" | "revokeAttestation" }>,
  ) => void;
}) {
  const gt = useGT();
  const [days, setDays] = useState(7);
  const [now, setNow] = useState(Date.now);
  const nextExpiry = Math.min(
    ...saved.map((row) => Date.parse(row.expiresAt)).filter((time) => time > now),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Expired attestations must stop appearing active while Settings stays open.
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(
      () => setNow(Date.now()),
      Math.min(2_147_483_647, Math.max(0, nextExpiry - Math.max(now, Date.now()) + 1)),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry, now]);
  const groups = new Map<string, NonNullable<RoutingPreview["billingSafety"]>>();
  for (const row of preview?.billingSafety ?? []) {
    groups.set(row.accountKey, [...(groups.get(row.accountKey) ?? []), row]);
  }
  // A server that sends its decision learns this from Claude. Only older ones need attestations.
  const learned = preview?.billingSafety?.some((row) => row.decision !== undefined) ?? false;
  const keys = new Set([...groups.keys(), ...saved.map((row) => row.accountKey)]);
  const rows = [...keys].map((accountKey) => {
    const aliases = groups.get(accountKey) ?? [];
    const attestation = saved.find((row) => row.accountKey === accountKey);
    const active = attestation && Date.parse(attestation.expiresAt) > now;
    const veto = aliases.some((row) => row.paidOnVeto || row.status === "on");
    const allowed =
      !veto && !active && aliases.some((row) => row.status === "unknown" && row.attestationAllowed);
    return { accountKey, aliases, attestation, active, veto, allowed };
  });
  return (
    <div className="grid min-w-0 gap-2 border-t border-border pt-3">
      <h4 className="text-sm font-medium">{gt`Claude extra usage`}</h4>
      <p className="text-xs text-muted-foreground">
        {preview?.billingSafety === undefined
          ? preview
            ? gt`This server did not report billing safety.`
            : gt`Run preview to check extra usage for this project and model.`
          : groups.size === 0
            ? gt`No Claude account could be verified.`
            : learned
              ? gt`Claude reports this while it works, so you do not need to confirm it.`
              : gt`Only attest after confirming that extra usage is off in Claude. This does not change your billing settings.`}
      </p>
      {canWrite && rows.some((row) => row.allowed) ? (
        <label className="flex flex-wrap items-center gap-2 text-xs">
          {gt`Attestation duration`}
          <select
            aria-label={gt`Attestation duration`}
            className={routingSelectClass}
            value={days}
            disabled={pending}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            <option value="1">{gt`1 day`}</option>
            <option value="7">{gt`7 days`}</option>
            <option value="30">{gt`30 days`}</option>
          </select>
        </label>
      ) : null}
      {rows.map(({ accountKey, aliases, attestation, active, veto, allowed }) => (
        <div
          key={accountKey}
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div className="grid min-w-0 gap-1 wrap-anywhere">
            {aliases.map((alias) => {
              const label =
                accounts.find((account) => account.id === alias.instanceId)?.label ??
                alias.instanceId;
              const status = veto
                ? gt`Paid extra usage on`
                : alias.decision === "reported_off"
                  ? gt`Off, reported by Claude`
                  : alias.decision === "reported_limited"
                    ? gt`On, but out of credits or at its limit, reported by Claude`
                    : alias.decision === "unreported"
                      ? gt`Not reported yet · Claude Auto can use it`
                      : alias.status === "verified_off"
                        ? gt`Verified off`
                        : alias.decision !== undefined
                          ? gt`Could not check`
                          : !alias.attestationAllowed
                            ? gt`Unverified · attestation unavailable`
                            : active
                              ? gt`Attested off`
                              : gt`Unverified · attestation required`;
              return (
                <span key={alias.instanceId}>
                  {label} · {status}
                </span>
              );
            })}
            {!aliases.length ? (
              <span>{gt`Saved account ${{ key: accountKey.slice(0, 12) }}`}</span>
            ) : null}
            {attestation ? (
              <span className="text-muted-foreground">
                {learned
                  ? gt`Saved attestation is no longer used`
                  : active
                    ? gt`Attestation expires ${{ time: routingLocalTime(attestation.expiresAt) }}`
                    : gt`Attestation expired ${{ time: routingLocalTime(attestation.expiresAt) }}`}
              </span>
            ) : null}
          </div>
          {canWrite && allowed ? (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() =>
                onAction({
                  type: "attest",
                  accountKey,
                  expiresAt: new Date(Date.now() + days * DAY).toISOString(),
                })
              }
            >{gt`Attest extra usage off`}</Button>
          ) : null}
          {canWrite && attestation ? (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => onAction({ type: "revokeAttestation", accountKey })}
            >
              {gt`Revoke attestation`}
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
