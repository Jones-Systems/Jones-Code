import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { ChevronDownIcon } from "lucide-react";
import { useId, useState } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { StatusBadge } from "./StatusParts";
import { changeReads, machineReads, type MachineTarget } from "./changeReads";
import { changeRows, parseChange, type Machine } from "./changeStatus";
import { installDeviceNames } from "./deviceNames";

const tones = {
  running: "success",
  restart: "warning",
  missing: "neutral",
  unknown: "neutral",
} as const;

function Answers({
  id,
  machines,
  query,
  select,
}: {
  id: EnvironmentId;
  machines: readonly Machine[];
  query: string;
  select: (value: string) => void;
}) {
  const gt = useGT();
  const builds = [
    ...new Set(
      machines.flatMap(({ builds }) =>
        [builds?.server.sha, builds?.desktop?.sha, builds?.installed].filter(
          (sha): sha is string => !!sha,
        ),
      ),
    ),
  ];
  const result = useAtomValue(changeReads(JSON.stringify({ id, ref: query, builds })));
  const recent = query === "recent";
  if (AsyncResult.isInitial(result) || result.waiting)
    return (
      <p>
        <T>Checking builds…</T>
      </p>
    );
  if (!AsyncResult.isSuccess(result) || result.value.status === "unavailable") {
    return recent ? (
      <p>
        <T>Can’t load recent pull requests from GitHub.</T>
      </p>
    ) : (
      <p>
        <T>Can’t tell. Check the number or commit and try again when GitHub is available.</T>
      </p>
    );
  }
  if (result.value.status === "unmerged")
    return (
      <p>
        <T>This pull request hasn’t been merged.</T>
      </p>
    );
  if (!result.value.changes.length)
    return (
      <p>
        <T>No merged pull requests yet.</T>
      </p>
    );
  const words = {
    running: gt`Running`,
    restart: gt`Installed, waiting for restart`,
    missing: gt`Missing`,
    unknown: gt`Can’t tell`,
  };
  return (
    <ul className="divide-y divide-border/70">
      {result.value.changes.map((change) => {
        const rows = changeRows(machines, change.sha, result.value.comparisons).map((row) => ({
          ...row,
          name:
            row.part === "server"
              ? gt`${{ machine: row.label }} server`
              : row.part === "desktop"
                ? gt`${{ machine: row.label }} desktop`
                : row.label,
        }));
        if (recent) {
          const summary = Object.entries(words)
            .flatMap(([status, word]) => {
              const names = rows
                .filter((row) => row.status === status)
                .flatMap((row) => {
                  if (
                    !row.part ||
                    !rows.some(
                      (other) =>
                        other.machineIndex === row.machineIndex &&
                        other.part !== row.part &&
                        other.status === status,
                    )
                  )
                    return [row.name];
                  return row.part === "server" ? [row.label] : [];
                });
              return names.length ? [word + " · " + names.join(", ")] : [];
            })
            .join("   /   ");
          return (
            <li key={change.number}>
              <button
                type="button"
                className="flex w-full min-w-0 cursor-pointer flex-col gap-1 rounded-md py-2 text-left hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                onClick={() => select("#" + change.number)}
              >
                <span className="max-w-full min-w-0 truncate text-foreground">
                  <span className="tabular-nums text-muted-foreground">#{change.number}</span>{" "}
                  {change.title}
                </span>
                <span className="shrink-0 whitespace-pre-wrap [overflow-wrap:anywhere] sm:max-w-2/3 sm:text-right">
                  {summary}
                </span>
              </button>
            </li>
          );
        }
        return (
          <li key={change.sha} className="space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-2">
              {change.number && (
                <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                  #{change.number} {change.title}
                </span>
              )}
              <code>{change.sha.slice(0, 8)}</code>
            </div>
            <ul className="space-y-2">
              {rows.map((row) => (
                <li
                  key={row.machineIndex + "-" + row.part}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1"
                >
                  <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                    {row.name}
                  </span>
                  <StatusBadge tone={tones[row.status]}>{words[row.status]}</StatusBadge>
                  {row.offline ? (
                    <span>
                      <T>Offline</T>
                    </span>
                  ) : (
                    <>
                      <span className="[overflow-wrap:anywhere]">
                        {row.build?.version}{" "}
                        {row.build?.sha && <code>{row.build.sha.slice(0, 8)}</code>}
                      </span>
                      {row.status === "unknown" && (
                        <span>
                          {!row.build
                            ? gt`Build unavailable`
                            : !row.build.sha
                              ? gt`No commit reported`
                              : gt`Couldn’t verify commit history`}
                        </span>
                      )}
                    </>
                  )}
                  <time
                    className="tabular-nums sm:ml-auto"
                    dateTime={new Date(row.checkedAt).toISOString()}
                  >{gt`Checked ${{ time: new Date(row.checkedAt).toLocaleTimeString() }}`}</time>
                </li>
              ))}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}

export function CheckChange({ compact }: { compact: boolean }) {
  const gt = useGT();
  const field = useId();
  const [text, setText] = useState("");
  const [query, setQuery] = useState<string | null>();
  const [expanded, setExpanded] = useState(!compact);
  const { environments } = useEnvironments();
  const id = usePrimaryEnvironmentId();
  const names = installDeviceNames(
    environments.map((env) => ({ key: env.environmentId, label: env.displayLabel })),
  );
  const targets = environments.map(
    ({ environmentId, displayLabel, connection, serverConfig }): MachineTarget => {
      const descriptor = serverConfig?.environment;
      return {
        id: environmentId,
        label: names.get(environmentId)?.short ?? displayLabel,
        connected: connection.phase === "connected",
        legacy:
          descriptor?.environmentId === environmentId
            ? {
                environmentId,
                server: {
                  version: descriptor.serverVersion,
                  sha: descriptor.jonesSource?.sha ?? null,
                },
                desktop: descriptor.capabilities.desktopAppUpdate
                  ? { version: null, sha: null }
                  : null,
                installed: null,
              }
            : null,
      };
    },
  );
  const atom = machineReads(JSON.stringify(targets));
  const refresh = useAtomRefresh(atom);
  const result = useAtomValue(atom);
  const select = (value: string) => {
    setText(value);
    const ref = parseChange(value);
    setQuery(ref);
    if (ref) refresh();
  };
  const answers = (ref: string) =>
    !id || !targets.length ? (
      <p>
        <T>Can’t tell. No machine is connected.</T>
      </p>
    ) : AsyncResult.isSuccess(result) && !result.waiting ? (
      <Answers id={id} machines={result.value} query={ref} select={select} />
    ) : AsyncResult.isFailure(result) ? (
      <p>
        <T>Can’t read the running builds.</T>
      </p>
    ) : (
      <p>
        <T>Checking builds…</T>
      </p>
    );
  return (
    <section
      data-change-check
      className="space-y-3 rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground"
    >
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          select(text);
        }}
      >
        <label
          htmlFor={field}
          className="flex w-full items-center gap-2 text-sm font-medium text-foreground"
        >
          <PullRequestGlyph.pullRequest className="size-4" aria-hidden />
          <T>Check a pull request or commit</T>
        </label>
        <div className="min-w-0 flex-1 text-foreground">
          <Input
            id={field}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setQuery(undefined);
            }}
            placeholder={gt`Link, PR number or commit`}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <Button type="submit" disabled={!text.trim()}>
          <T>Check</T>
        </Button>
      </form>
      <div role="status" className="empty:hidden">
        {query === null ? (
          <T>Enter a Jones Code pull request number, commit or GitHub link.</T>
        ) : query ? (
          answers(query)
        ) : null}
      </div>
      <div className="border-t border-border/70 pt-2">
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between py-1 font-medium text-foreground"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <T>Last 10 merged pull requests</T>
          <ChevronDownIcon aria-hidden className={expanded ? "size-4 rotate-180" : "size-4"} />
        </button>
        {expanded && answers("recent")}
      </div>
    </section>
  );
}
