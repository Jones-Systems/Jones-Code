import type { VoiceReviewDiagnostics } from "@t3tools/contracts/voiceReview";
import { msg, T, useGT, Var } from "gt-react";
import { useEffect, useState } from "react";
import { m } from "../../jones/i18n/messages";
import { Button } from "../ui/button";

/** Readable copy for the server's withholding tokens; unknown tokens show as reported. */
function unavailableLabel(token: string) {
  switch (token) {
    case "manifest":
      return m(msg("Context coverage is not shown for this prompt."));
    case "manifest_detail":
      return m(msg("Some context coverage details are not shown."));
    case "usage_detail":
      return m(msg("Some usage details are not shown."));
    case "jobs":
      return m(msg("Some routing jobs could not be shown."));
    default:
      return token;
  }
}

function errorTag(error: unknown) {
  return typeof error === "object" && error !== null && "_tag" in error ? error._tag : null;
}

/** A refusal the server gave for this prompt; an earlier reading no longer stands. */
function definitiveRefusal(error: unknown) {
  switch (errorTag(error)) {
    case "VoiceReviewNotConfiguredError":
    case "VoiceReviewForbiddenError":
    case "VoiceReviewNotFoundError":
      return true;
    default:
      return false;
  }
}

function diagnosticsError(error: unknown, previous: boolean) {
  switch (errorTag(error)) {
    case "VoiceReviewNotConfiguredError":
      return m(msg("Voice review is not configured for this environment."));
    case "VoiceReviewForbiddenError":
      return m(msg("This session cannot read routing diagnostics."));
    case "VoiceReviewNotFoundError":
      return m(msg("Routing diagnostics are not available for this prompt."));
    default:
      return previous
        ? m(msg("Routing diagnostics could not be refreshed. Showing the previous reading."))
        : m(msg("Routing diagnostics unavailable. Refresh to try reading them again."));
  }
}

/**
 * Read-only routing diagnostics for one draft, loaded when its disclosure opens. A reading
 * taken at an earlier prompt revision stays on screen, marked as older than the prompt, until
 * the server refuses a refresh.
 */
export function RoutingDiagnostics({
  draftId,
  currentRevision,
  fetchDiagnostics,
  textRetained = true,
}: {
  draftId: string;
  /** The prompt revision the caller currently shows, when known. */
  currentRevision?: number | undefined;
  fetchDiagnostics: (id: string) => Promise<VoiceReviewDiagnostics>;
  textRetained?: boolean;
}) {
  const gt = useGT();
  const [data, setData] = useState<VoiceReviewDiagnostics | null>(null);
  // The failed read's cause; its copy depends on whether an earlier reading is still shown.
  const [error, setError] = useState<{ readonly cause: unknown } | null>(null);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);

  const [request, setRequest] = useState({ id: draftId, refresh, fetchDiagnostics, textRetained });
  if (
    request.id !== draftId ||
    request.refresh !== refresh ||
    request.textRetained !== textRetained ||
    request.fetchDiagnostics !== fetchDiagnostics
  ) {
    // A refresh of the same prompt keeps its previous reading on screen until a new one arrives.
    if (request.id !== draftId || request.textRetained !== textRetained) setData(null);
    setRequest({ id: draftId, refresh, fetchDiagnostics, textRetained });
    setError(null);
    setLoading(true);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load routing diagnostics for this request and ignore responses after its viewer retires.
  useEffect(() => {
    let active = true;
    void request
      .fetchDiagnostics(request.id)
      .then(
        (value) => {
          if (active)
            setData(
              request.textRetained
                ? value
                : {
                    ...value,
                    jobs: value.jobs.map((job) => ({ ...job, manifest: {}, input_digest: "" })),
                  },
            );
        },
        (cause: unknown) => {
          if (!active) return;
          // Only a transient failure keeps the previous reading on screen.
          if (definitiveRefusal(cause)) setData(null);
          setError({ cause });
        },
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [request]);
  // The newest known revision: the server's, or the caller's after a later edit. Only a newer
  // prompt makes the reading stale; an older caller view does not.
  const newerRevision = Math.max(data?.current_draft_revision ?? 0, currentRevision ?? 0);
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Routing diagnostics">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p>Routing jobs are temporary inference tasks. They do not have an interactive chat.</p>
        <Button
          variant="outline"
          size="compact"
          disabled={loading}
          onClick={() => setRefresh((value) => value + 1)}
        >
          Refresh diagnostics
        </Button>
      </div>
      {loading ? <p role="status">Loading routing diagnostics…</p> : null}
      {error ? <p role="alert">{diagnosticsError(error.cause, data !== null)}</p> : null}
      {data ? (
        <>
          <p>
            Routing: {data.routing_state} · prompt revision {data.draft_revision}
          </p>
          {newerRevision > data.draft_revision ? (
            <p role="status">
              <T>
                Read at revision <Var>{data.draft_revision}</Var>; the prompt is now at revision{" "}
                <Var>{newerRevision}</Var>. Refresh diagnostics.
              </T>
            </p>
          ) : null}
          {data.unavailable.length > 0 ? (
            <ul className="m-0 list-none space-y-1 p-0" aria-label={gt`Not shown`}>
              {/* A repeated token adds nothing and would repeat a key, so each shows once. */}
              {[...new Set(data.unavailable)].map((token) => (
                <li key={token} className="wrap-anywhere">
                  {unavailableLabel(token)}
                </li>
              ))}
            </ul>
          ) : null}
          {data.jobs.length === 0 && !data.unavailable.includes("jobs") ? (
            <p>No routing jobs observed.</p>
          ) : null}
          {data.jobs.map((job) => (
            <article key={job.job_id} className="flex min-w-0 flex-col gap-2 rounded-md border p-3">
              <h4 className="font-medium wrap-anywhere">
                {job.job_id} · {job.state}
              </h4>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt>Requested model</dt>
                <dd className="wrap-anywhere">
                  {job.requested_model ?? "Unavailable"} ·{" "}
                  {job.requested_effort ?? "effort unavailable"}
                </dd>
                <dt>Observed model</dt>
                <dd className="wrap-anywhere">
                  {job.observed_model ?? "Unavailable"} ·{" "}
                  {job.observed_effort ?? "effort unavailable"}
                </dd>
                <dt>Validation</dt>
                <dd className="wrap-anywhere">{job.validation_outcome ?? "Not observed"}</dd>
                <dt>Void reason</dt>
                <dd className="wrap-anywhere">{job.void_reason ?? "None reported"}</dd>
                {textRetained && job.input_digest !== "" ? (
                  <>
                    <dt>Input digest</dt>
                    <dd className="break-all">{job.input_digest}</dd>
                  </>
                ) : null}
              </dl>
              {textRetained && Object.keys(job.manifest).length > 0 ? (
                <details>
                  <summary className="cursor-pointer">Context coverage and provenance</summary>
                  <pre className="whitespace-pre-wrap wrap-anywhere">
                    {JSON.stringify(job.manifest, null, 2)}
                  </pre>
                </details>
              ) : null}
              <details>
                <summary className="cursor-pointer">Reported usage</summary>
                <pre className="whitespace-pre-wrap wrap-anywhere">
                  {JSON.stringify(job.usage, null, 2)}
                </pre>
              </details>
            </article>
          ))}
        </>
      ) : null}
    </section>
  );
}
