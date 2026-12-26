import type { AnyRouter } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";
import {
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { stackedThreadToast, type ThreadToastData } from "../../components/ui/toast";
import { useThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";

export function openSuperwhisperTarget(router: AnyRouter, target: ComposerThreadTarget) {
  const current = resolveLiveComposerDraftTarget(target);
  if (current === null) return;
  if (typeof current === "string") {
    void router.navigate({ to: "/draft/$draftId", params: { draftId: current } });
  } else {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(current),
    });
  }
}

function PlainTarget({ label }: { label: string }) {
  return (
    <span className="line-clamp-2 block w-fit max-w-full font-normal wrap-anywhere text-muted-foreground">
      {label}
    </span>
  );
}

function SuperwhisperToastLink({
  router,
  target,
  fallbackLabel,
}: {
  router: AnyRouter;
  target: ComposerThreadTarget;
  fallbackLabel: string | undefined;
}) {
  const m = useMessages();
  const liveTarget = useComposerDraftStore((state): ComposerThreadTarget | null => {
    if (typeof target !== "string") return target;
    const promoted = state.promotedDraftRedirects[target] ?? state.promotedRetainedDrafts[target];
    if (promoted) return promoted;
    const session = state.draftThreadsByThreadKey[target];
    if (session?.promotedTo) return session.promotedTo;
    return session || state.draftsByThreadKey[target] ? target : null;
  });
  const thread = useThreadShell(
    liveTarget !== null && typeof liveTarget !== "string" ? liveTarget : null,
  );
  const label =
    thread?.title.trim() ||
    fallbackLabel?.trim() ||
    (liveTarget === null || typeof liveTarget === "string"
      ? m(msg("New draft"))
      : m(msg("Untitled thread")));
  if (liveTarget === null) return <PlainTarget label={label} />;
  return (
    <button
      type="button"
      className="line-clamp-2 block w-fit max-w-full cursor-pointer text-left font-normal wrap-anywhere text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      onClick={() => openSuperwhisperTarget(router, liveTarget)}
    >
      {label}
    </button>
  );
}

export function superwhisperTargetToast({
  type,
  title,
  description,
  timeout,
  router,
  target,
  fallbackLabel,
  data,
}: {
  type: "success" | "warning" | "error";
  title: string;
  description?: string | undefined;
  timeout?: number | undefined;
  router: AnyRouter | undefined;
  target: ComposerThreadTarget | null;
  fallbackLabel: string | undefined;
  data?: Omit<ThreadToastData, "actionLayout">;
}) {
  const rest = {
    ...(timeout === undefined ? {} : { timeout }),
    ...(data === undefined ? {} : { data }),
  };
  if (!router || target === null) {
    const label = fallbackLabel?.trim();
    return stackedThreadToast({
      type,
      title: label ? (
        <span className="flex flex-col gap-0.5">
          <span>{title}</span>
          <PlainTarget label={label} />
        </span>
      ) : (
        title
      ),
      description,
      ...rest,
    });
  }
  return stackedThreadToast({
    type,
    title: (
      <span className="flex flex-col gap-0.5">
        <span>{title}</span>
        <SuperwhisperToastLink router={router} target={target} fallbackLabel={fallbackLabel} />
      </span>
    ),
    description,
    ...rest,
  });
}
