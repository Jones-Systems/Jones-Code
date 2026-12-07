import { useEffect, useRef, useState } from "react";
import { part, plural, T, useGT } from "gt-react";
import type {
  ClearOlderResult,
  Item,
} from "@t3tools/client-runtime/jones/remoteAdmission/controller";
import { Button } from "../../components/ui/button";
import { useNowSecond } from "../../hooks/useNowSecond";

type AgeUnit = "minutes" | "hours" | "days";

const AGE_PRESETS: readonly { label: string; amount: number; unit: AgeUnit }[] = [
  { label: "15m", amount: 15, unit: "minutes" },
  { label: "1h", amount: 1, unit: "hours" },
  { label: "6h", amount: 6, unit: "hours" },
  { label: "24h", amount: 24, unit: "hours" },
  { label: "3d", amount: 3, unit: "days" },
  { label: "7d", amount: 7, unit: "days" },
];

const UNIT_MS: Record<AgeUnit, number> = {
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

function ageThresholdLabel(amount: number, unit: AgeUnit): string {
  const singular = unit.slice(0, -1);
  return `${amount} ${amount === 1 ? singular : unit}`;
}

export function ClearOlderRequestsPopover({
  disabled,
  loadedRecords,
  hasMorePages,
  onClearOlder,
}: {
  disabled: boolean;
  loadedRecords: readonly Item[];
  hasMorePages: boolean;
  onClearOlder: (cutoffMs: number, label: string) => Promise<ClearOlderResult>;
}) {
  const gt = useGT();
  const nowMs = useNowSecond();
  const [open, setOpen] = useState(false);
  const [amountInput, setAmountInput] = useState("1");
  const [unit, setUnit] = useState<AgeUnit>("hours");
  const [running, setRunning] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Dismiss the popover on outside click or Escape when open.
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && containerRef.current.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  const parsedAmount = Number(amountInput);
  const validAmount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : null;
  const thresholdMs = validAmount ? validAmount * UNIT_MS[unit] : null;
  const cutoffMs = thresholdMs ? nowMs - thresholdMs : null;
  const loadedMatchCount = cutoffMs
    ? loadedRecords.filter((item) => {
        if (item.record.status !== "held") return false;
        const createdMs = Date.parse(item.record.createdAt);
        return Number.isFinite(createdMs) && createdMs < cutoffMs;
      }).length
    : 0;
  const label = validAmount ? ageThresholdLabel(validAmount, unit) : "";

  const handleConfirm = () => {
    if (!validAmount || !cutoffMs || running) return;
    setRunning(true);
    void onClearOlder(cutoffMs, label)
      .then(() => {
        setOpen(false);
      })
      .finally(() => {
        setRunning(false);
      });
  };

  return (
    <div ref={containerRef} className="relative">
      <Button
        size="sm"
        variant="outline"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((prev) => !prev)}
      >
        <T>Clear older…</T>
      </Button>
      {open ? (
        <div
          role="dialog"
          aria-label={gt`Clear older requests`}
          className="absolute right-0 top-full z-40 mt-2 w-72 rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg/10"
        >
          <p className="text-xs font-medium">
            <T>Deny requests older than</T>
          </p>
          <div className="mt-2 flex flex-wrap gap-1">
            {AGE_PRESETS.map((preset) => {
              const active = validAmount === preset.amount && unit === preset.unit;
              return (
                <Button
                  key={preset.label}
                  size="compact"
                  variant={active ? "secondary" : "outline"}
                  disabled={running}
                  onClick={() => {
                    setAmountInput(String(preset.amount));
                    setUnit(preset.unit);
                  }}
                >
                  {preset.label}
                </Button>
              );
            })}
          </div>
          <div className="mt-2.5 flex items-center gap-2">
            <input
              type="number"
              min="1"
              step="1"
              aria-label={gt`Age amount`}
              disabled={running}
              value={amountInput}
              onChange={(event) => setAmountInput(event.target.value)}
              className="h-8 w-20 rounded-md border bg-background px-2 text-xs tabular-nums focus-visible:outline-2 focus-visible:outline-ring"
            />
            <select
              aria-label={gt`Age unit`}
              disabled={running}
              value={unit}
              onChange={(event) => setUnit(event.target.value as AgeUnit)}
              className="h-8 flex-1 rounded-md border bg-background px-2 text-xs focus-visible:outline-2 focus-visible:outline-ring"
            >
              <option value="minutes">{gt`minutes`}</option>
              <option value="hours">{gt`hours`}</option>
              <option value="days">{gt`days`}</option>
            </select>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {validAmount
              ? hasMorePages
                ? gt`${plural(
                    { count: loadedMatchCount },
                    {
                      one: part`${{ count: loadedMatchCount }} loaded request matches; older unloaded pages will also be checked.`,
                      other: part`${{ count: loadedMatchCount }} loaded requests match; older unloaded pages will also be checked.`,
                    },
                  )}`
                : gt`${plural(
                    { count: loadedMatchCount },
                    {
                      one: part`${{ count: loadedMatchCount }} held request older than ${{ label }}.`,
                      other: part`${{ count: loadedMatchCount }} held requests older than ${{ label }}.`,
                    },
                  )}`
              : gt`Enter a positive age.`}
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <Button
              size="compact"
              variant="ghost"
              disabled={running}
              onClick={() => setOpen(false)}
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="compact"
              variant="destructive"
              disabled={!validAmount || running || (!hasMorePages && loadedMatchCount === 0)}
              onClick={handleConfirm}
            >
              {running ? gt`Denying…` : gt`Deny older`}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
