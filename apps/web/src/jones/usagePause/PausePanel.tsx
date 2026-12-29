import { useGT, useMessages, T, Var } from "gt-react";
import { useState } from "react";
import { CirclePauseIcon, CheckIcon } from "lucide-react";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  PauseEntry,
  PauseProposal,
  PauseRecord,
  PauseReport,
  PauseRule,
  PauseSettings,
} from "@t3tools/contracts/jones/usagePause";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  coverage,
  entryText,
  machinesFor,
  pauseText,
  points,
  providerName,
  summary,
} from "@t3tools/client-runtime/jones/usage-pause";
import { randomUUID } from "../../lib/utils";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Switch } from "../../components/ui/switch";

const date = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
type Save = (next: PauseSettings) => Promise<boolean>;
export function PauseBanner({
  record,
  onSend,
}: {
  record: PauseRecord;
  onSend?: (() => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm"
    >
      <CirclePauseIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">{pauseText(record, resolve)}</span>
      {onSend ? (
        <Button size="sm" variant="outline" onClick={onSend}>
          {gt`Send anyway`}
        </Button>
      ) : null}
    </div>
  );
}

const evidenceFor = (r: PauseRecord) => r.trigger ?? r.preview ?? r.decision;

function sameReadings(a: PauseRecord, b: PauseRecord) {
  const first = evidenceFor(a).readings;
  const second = evidenceFor(b).readings;
  if (first.length !== second.length) return false;
  const byKey = new Map(first.map((r) => [r.key, r]));
  return second.every((r) => {
    const shared = byKey.get(r.key);
    return (
      shared && shared.left === r.left && shared.label === r.label && shared.checked === r.checked
    );
  });
}

function Readings({ record }: { record: PauseRecord }) {
  const gt = useGT();
  const resolve = useMessages();
  const evidence = evidenceFor(record);
  return (
    <div className="space-y-2">
      {record.trigger || record.preview ? (
        <p>
          {date(evidence.at)} · {summary(evidence, record.rule, resolve)}
        </p>
      ) : null}
      <ul className="space-y-1 text-muted-foreground">
        {evidence.readings.map((r) => (
          <li className="flex flex-wrap items-baseline justify-between gap-x-3" key={r.key}>
            <span className="min-w-0 break-all">{r.label}</span>
            <span className="tabular-nums">
              {r.left === null ? gt`Unreadable` : gt`${{ left: points(r.left) }}% left`}
              {r.checked > 0 ? " · " + date(r.checked) : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Counts({ entries }: { entries: PauseRecord["entries"] }) {
  const gt = useGT();
  const counts = { stopped: 0, interrupted: 0, running: 0, held: 0, released: 0, unverified: 0 };
  for (const entry of entries) counts[entry.releasedAt ? "released" : entry.state]++;
  const { stopped, interrupted, running, held, released, unverified } = counts;
  const labels = [
    released && gt`${{ released }} allowed to start`,
    stopped && gt`${{ stopped }} stopped`,
    interrupted && gt`${{ interrupted }} interrupted`,
    running && gt`${{ running }} still running`,
    held && gt`${{ held }} held`,
    unverified && gt`${{ unverified }} unknown`,
  ].filter(Boolean);
  return <p>{labels.length ? labels.join(" · ") : gt`Nothing to pause`}</p>;
}

function Receipt({
  record,
  now,
  environmentId,
  here,
  send,
}: {
  record: PauseRecord;
  here: EnvironmentId;
  now: number;
  environmentId: EnvironmentId;
  send?: (e: PauseEntry) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { trigger, entries } = record;
  return (
    <div className="space-y-2">
      {trigger ? <Counts entries={entries} /> : null}
      <ul className="space-y-1">
        {entries.map((e) => (
          <li key={e.runId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <a
              className="min-w-0 flex-1 truncate underline underline-offset-2"
              href={`${here === environmentId ? "" : "/linked/" + encodeURIComponent(here)}/${encodeURIComponent(environmentId)}/${encodeURIComponent(e.threadId)}`}
            >
              {e.title || gt`Untitled thread`}
            </a>
            <span className="text-muted-foreground">{entryText(e, record, now, resolve)}</span>
            {send && e.owner && e.state === "held" && !e.releasedAt ? (
              <Button size="xs" variant="outline" onClick={() => send(e)}>
                {gt`Send anyway`}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Editor({
  initial,
  report,
  submit,
  cancel,
}: {
  initial: PauseProposal;
  report: PauseReport;
  submit: (value: PauseProposal, mode: "on" | "preview") => void;
  cancel: () => void;
}) {
  const gt = useGT();
  const [driver, setDriver] = useState(initial.driver);
  const [floor, setFloor] = useState(String(initial.floor));
  const [fallback, setFallback] = useState(String(initial.fallback ?? 50));
  const [useFallback, setUseFallback] = useState(initial.fallback !== null);
  const readings = report.machines[0]?.receipt?.readings ?? [];
  const accounts = readings.filter((r) => r.driver === driver);
  const valid =
    floor.trim() !== "" &&
    Number(floor) >= 0 &&
    Number(floor) <= 25600 &&
    (!useFallback || (fallback.trim() !== "" && Number(fallback) >= 0 && Number(fallback) <= 100));
  const value = { driver, floor: Number(floor), fallback: useFallback ? Number(fallback) : null };
  const total = accounts.reduce((sum, r) => sum + (r.left ?? 0), 0);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-2">
        {gt`Pause`}
        <select
          aria-label={gt`Provider`}
          className="rounded-md border border-input bg-background px-2 py-1 font-medium"
          value={driver}
          onChange={(e) => setDriver(ProviderDriverKind.make(e.target.value))}
        >
          {[...new Set([initial.driver, ...readings.map((r) => r.driver)])].map((id) => (
            <option key={id} value={id}>
              {providerName(id)}
            </option>
          ))}
        </select>
        {gt`when all accounts together have`}
        <span className="inline-flex w-20">
          <Input
            size="sm"
            aria-label={gt`Combined floor`}
            type="number"
            min={0}
            max={25600}
            value={floor}
            onChange={(e) => setFloor(e.target.value)}
          />
        </span>
        {gt`% left or less.`}
      </div>
      <p className="text-xs text-muted-foreground">
        {!accounts.some((r) => r.left !== null)
          ? gt`No accounts could be read. Work will continue.`
          : accounts.some((r) => r.left === null)
            ? gt`Some accounts couldn’t be read.`
            : valid && total > value.floor
              ? gt`${{ left: points(total) }}% left on this machine · ${{ margin: points(total - value.floor) }} points above the floor`
              : gt`${{ left: points(total) }}% left on this machine`}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Switch
          size="sm"
          aria-label={gt`Use fallback`}
          checked={useFallback}
          onCheckedChange={setUseFallback}
        />
        <span>{gt`If some accounts can’t be read, pause when any readable one has less than`}</span>
        <span className="inline-flex w-16">
          <Input
            size="sm"
            aria-label={gt`Fallback`}
            type="number"
            min={0}
            max={100}
            disabled={!useFallback}
            value={fallback}
            onChange={(e) => setFallback(e.target.value)}
          />
        </span>{" "}
        {gt`% left.`}
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {gt`Each account contributes up to 100% of its session.`}{" "}
        {useFallback ? null : gt`Missing accounts count as zero for new starts only.`}{" "}
        {gt`If none can be read, work continues. Running turns get up to 15 minutes to save, or until the total drops 10 points below the floor.`}
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={cancel}>
          {gt`Cancel`}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={!valid}
          onClick={() => submit(value, "preview")}
        >
          {gt`Preview only`}
        </Button>
        <Button size="sm" disabled={!valid} onClick={() => submit(value, "on")}>
          {gt`Turn on`}
        </Button>
      </div>
    </div>
  );
}

export function PausePanel({
  report,
  settings,
  save,
  busy = false,
}: {
  report: PauseReport;
  settings: PauseSettings;
  save?: Save;
  busy?: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [editing, setEditing] = useState<PauseProposal | null>(null);
  const { rules, proposal } = settings;
  const local = report.machines.find((m) => m.environmentId === report.here)?.receipt;
  const replace = (rule: PauseRule, previousId?: string) => {
    const id = previousId ?? rule.id;
    return save?.({ ...settings, rules: rules.map((r) => (r.id === id ? rule : r)) });
  };
  // A machine that missed the off revision must not reuse a past trigger or exception.
  const turnOn = (rule: PauseRule) =>
    replace(
      {
        ...rule,
        id: rule.mode === "off" ? randomUUID() : rule.id,
        mode: "on",
        allow: [],
      },
      rule.id,
    );
  const submit = async (value: PauseProposal, mode: "preview" | "on") => {
    const rule: PauseRule = {
      ...value,
      id: randomUUID(),
      mode,
      allow: [],
      expected: local?.readings.filter((r) => r.driver === value.driver).map((r) => r.key) ?? [],
    };
    if (await save?.({ rules: [...rules, rule], proposal: null })) setEditing(null);
  };
  const stored = local?.records ?? [];
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="font-medium">{gt`Pause rules`}</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {gt`Applies to linked machines. Cloud agents can’t be stopped.`}
          </p>
        </div>
        {save && !editing ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              setEditing({ driver: ProviderDriverKind.make("codex"), floor: 150, fallback: 50 })
            }
          >
            {gt`Add rule`}
          </Button>
        ) : null}
      </div>
      {proposal && save && !editing ? (
        <div className="flex flex-wrap items-center gap-2">
          {gt`An agent suggested a rule for ${{ provider: providerName(proposal.driver) }}. It’s off.`}
          <Button variant="outline" size="sm" onClick={() => setEditing(proposal)}>
            {gt`Review`}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void save({ ...settings, proposal: null })}
          >
            {gt`Dismiss`}
          </Button>
        </div>
      ) : null}
      {editing ? (
        <Editor
          report={report}
          initial={editing}
          submit={(value, mode) => void submit(value, mode)}
          cancel={() => setEditing(null)}
        />
      ) : null}
      {rules
        .filter(
          (r) =>
            !stored.some(
              (rec) =>
                rec.origin === report.here && rec.rule.id === r.id && rec.rule.mode === r.mode,
            ),
        )
        .map((r) => (
          <p key={r.id} role="status">
            {gt`Waiting for ${{ provider: providerName(r.driver) }} rule confirmation…`}
          </p>
        ))}
      {stored.map((record) => {
        const { rule, origin, trigger, decision } = record;
        const canEdit =
          save &&
          origin === report.here &&
          rules.some((r) => r.id === rule.id && r.mode === rule.mode);
        const machines = machinesFor(report, origin, rule).map((machine) => {
          const local = machine.record;
          if (!local) return { ...machine, shared: false, differentTime: false, grouped: false };
          const shared = sameReadings(record, local);
          const differentTime = date(evidenceFor(local).at) !== date(evidenceFor(record).at);
          const grouped =
            shared &&
            !differentTime &&
            !local.entries.length &&
            Boolean(local.trigger) === Boolean(record.trigger);
          return { ...machine, shared, differentTime, grouped };
        });
        const grouped = machines.filter((machine) => machine.grouped);
        const active = !!trigger && rule.mode === "on";
        return (
          <section key={origin + rule.id} className="space-y-2 border-t border-border pt-3">
            {active ? <PauseBanner record={record} /> : null}
            <p>
              <T>
                Pause{" "}
                <strong>
                  <Var>{providerName(rule.driver)}</Var>
                </strong>{" "}
                when <strong>all accounts together</strong> have{" "}
                <strong>
                  <Var>{rule.floor}</Var>%
                </strong>{" "}
                left or less.
              </T>
            </p>
            {rule.fallback !== null ? (
              <p className="text-xs text-muted-foreground">
                {gt`If some accounts can’t be read, pause below ${{ fallback: rule.fallback }}% on any readable account.`}
              </p>
            ) : null}
            <p className="text-sm">
              {active ? null : <strong>{pauseText(record, resolve)} · </strong>}
              {summary(decision, rule, resolve)}
            </p>
            {canEdit ? (
              <div className="flex flex-wrap items-center gap-2">
                {rule.mode !== "on" ? (
                  <Button size="sm" onClick={() => void turnOn(rule)}>
                    {gt`Turn on`}
                  </Button>
                ) : null}
                {rule.mode !== "off" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void replace({ ...rule, mode: "off" })}
                  >
                    {active ? gt`Resume and turn off rule` : gt`Turn off`}
                  </Button>
                ) : null}
                {active ? (
                  <span className="text-xs text-muted-foreground">
                    {gt`Resumes up to two per machine every 30 seconds.`}
                  </span>
                ) : null}
              </div>
            ) : null}
            <details className="text-xs">
              <summary className="cursor-pointer text-muted-foreground">
                {origin === report.here
                  ? coverage(report, origin, rule, resolve)
                  : gt`Copied from a linked machine`}{" "}
                · {gt`Details`}
              </summary>
              <div className="mt-2 divide-y divide-border">
                <div className="py-3">
                  <Readings record={record} />
                </div>
                {machines
                  .filter((m) => !m.grouped && (m.record || origin !== report.here))
                  .map((m) => (
                    <div key={m.environmentId} className="space-y-2 py-3">
                      <div className="flex flex-wrap items-center gap-1.5 font-medium">
                        {m.record ? <CheckIcon className="size-3.5" aria-hidden /> : null}
                        {m.label}
                        {m.record ? null : " · " + gt`Unknown`}
                        {m.shared && m.differentTime && m.record
                          ? " · " + date(evidenceFor(m.record).at)
                          : null}
                      </div>
                      {m.record && !m.shared ? <Readings record={m.record} /> : null}
                      {m.record ? (
                        <Receipt
                          here={report.here}
                          record={m.record}
                          now={m.receipt?.checked ?? decision.at}
                          environmentId={m.environmentId}
                          {...(canEdit && active
                            ? {
                                send: (e: PauseEntry) =>
                                  void replace({
                                    ...rule,
                                    allow: [
                                      ...rule.allow,
                                      { environmentId: m.environmentId, runId: e.runId },
                                    ],
                                  }),
                              }
                            : {})}
                        />
                      ) : null}
                    </div>
                  ))}
                {grouped.length ? (
                  <div className="flex items-start gap-1.5 py-3">
                    <CheckIcon className="mt-px size-3.5 shrink-0" aria-hidden />
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="min-w-0 break-words font-medium">
                        {grouped.map((m) => m.label).join(", ")}
                      </span>
                      {trigger ? (
                        <span className="text-muted-foreground">{gt`Nothing to pause`}</span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            </details>
          </section>
        );
      })}
    </fieldset>
  );
}
