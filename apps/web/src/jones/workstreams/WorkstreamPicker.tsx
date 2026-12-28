import { Fragment, useRef, useState } from "react";
import {
  openPersonalWorkstreams,
  personalThreadKey,
  personalWorkstreamClosedLifecycle,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import {
  Dialog,
  DialogDescription,
  DialogPopup,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Separator } from "../../components/ui/separator";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { showPersonalFailure } from "./personalNotifications";
import { assignPersonalThreads } from "./personalThreadAssignmentMenu";
import type { WorkstreamNameIconProject } from "./WorkstreamNameIconPicker";
import { findWorkstreamNameIconProject } from "./workstreamNameIconMenuImages";

export function WorkstreamPicker({
  controller,
  nameIconProjects = [],
  thread,
  additionalThreads = [],
  canOperate = () => true,
  onClose,
}: {
  controller: PersonalWorkstreamsController;
  nameIconProjects?: readonly WorkstreamNameIconProject[] | undefined;
  thread: PersonalThreadRef;
  additionalThreads?: readonly PersonalThreadRef[];
  canOperate?: () => boolean;
  onClose: () => void;
}) {
  const gt = useGT();
  const state = useAtomValue(controller.state);
  const threads = [thread, ...additionalThreads];
  const bulk = threads.length > 1;
  const canAssign = () => canOperate() && threads.every((item) => controller.canAssign(item));
  const key = personalThreadKey(thread);
  const savedWorkstreamId = state.assignmentsByThreadKey.get(key)?.workstreamId;
  const historicalWorkstream = state.workstreams.find(
    (item) =>
      item.id === savedWorkstreamId && personalWorkstreamClosedLifecycle(state, item) !== null,
  );
  const automaticWorkstream = state.autoAssignedThreadKeys?.has(key)
    ? state.workstreams.find(
        (item) => item.id === state.assignmentsByThreadKey.get(key)?.workstreamId,
      )
    : undefined;
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const assignToWorkstream = async (id: string | null, create: boolean) => {
    if (bulk) {
      let destinationId = id;
      if (create) {
        const result = await controller.create({ name: query.trim() });
        if (!result.ok) {
          showPersonalFailure(result.failure);
          return;
        }
        destinationId = result.value.id;
        setQuery("");
      }
      if (await assignPersonalThreads({ controller, threads, id: destinationId, canOperate }))
        onClose();
      return;
    }
    const result = create
      ? await controller.createAndAssign(thread, query.trim())
      : await controller.assign(thread, id);
    if (result.ok) onClose();
    else showPersonalFailure(result.failure);
  };
  const choose = async (id: string | null, create = false) => {
    if (pending.current || !canAssign()) return;
    pending.current = true;
    setBusy(true);
    await assignToWorkstream(id, create).finally(() => {
      pending.current = false;
      setBusy(false);
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {bulk
              ? gt`Move ${{ count: threads.length }} threads to Workstream`
              : gt`Move to Workstream`}
          </DialogTitle>
          {!bulk && historicalWorkstream ? (
            <DialogDescription>
              This thread appears in Unassigned. Its saved Workstream is {historicalWorkstream.name}
              .
            </DialogDescription>
          ) : !bulk && automaticWorkstream ? (
            <DialogDescription>
              Assigned automatically to {automaticWorkstream.name} from a queued prompt. Choose
              another Workstream or remove it.
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <Input
          aria-label={gt`Search Workstreams`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          maxLength={160}
        />
        <div className="grid gap-1 py-3">
          {openPersonalWorkstreams(state)
            .filter((item) => item.name.toLowerCase().includes(query.toLowerCase()))
            .map((item) => {
              const iconProject = findWorkstreamNameIconProject(nameIconProjects, item);
              return (
                <Button
                  key={item.id}
                  variant="ghost"
                  disabled={busy || !canAssign()}
                  onClick={() => void choose(item.id)}
                >
                  {iconProject ? (
                    <ProjectFavicon project={iconProject} className="size-3.5 shrink-0" />
                  ) : null}
                  {item.name}
                </Button>
              );
            })}
          <Button variant="ghost" disabled={busy || !canAssign()} onClick={() => void choose(null)}>
            {!bulk && historicalWorkstream ? "Remove saved Workstream" : "Unassigned"}
          </Button>
          {query.trim() ? (
            <Button
              disabled={busy || !canAssign() || !state.canCreate}
              onClick={() => void choose(null, true)}
            >
              Create “{query.trim()}” and move
            </Button>
          ) : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

export function DraftWorkstreamPicker({
  controller,
  groups,
  canCreate,
  nameIconProjects = [],
  onSelect,
  onClose,
}: {
  controller: Pick<PersonalWorkstreamsController, "create">;
  /** Shown in order, with a divider between groups. */
  groups: readonly (readonly PersonalWorkstreamView[])[];
  canCreate: boolean;
  nameIconProjects?: readonly WorkstreamNameIconProject[] | undefined;
  onSelect: (workstreamId: string | null) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);

  const runCreate = async (trimmed: string) => {
    const result = await controller.create({ name: trimmed });
    if (!result.ok) {
      showPersonalFailure(result.failure);
      return;
    }
    onSelect(result.value.id);
    onClose();
  };

  const createAndSelect = async () => {
    const trimmed = query.trim();
    if (!trimmed || pending.current || !canCreate) return;
    pending.current = true;
    setBusy(true);
    await runCreate(trimmed).finally(() => {
      pending.current = false;
      setBusy(false);
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Choose Workstream`}</DialogTitle>
        </DialogHeader>
        <Input
          aria-label={gt`Search Workstreams`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          maxLength={160}
        />
        <div className="grid gap-1 py-3">
          {groups
            .map((group) =>
              group.filter((item) => item.name.toLowerCase().includes(query.toLowerCase())),
            )
            .filter((group) => group.length > 0)
            .map((group, index) => (
              <Fragment key={group[0]!.id}>
                {index > 0 ? <Separator className="my-1" /> : null}
                {group.map((item) => {
                  const iconProject = findWorkstreamNameIconProject(nameIconProjects, item);
                  return (
                    <Button
                      key={item.id}
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        onSelect(item.id);
                        onClose();
                      }}
                    >
                      {iconProject ? (
                        <ProjectFavicon project={iconProject} className="size-3.5 shrink-0" />
                      ) : null}
                      {item.name}
                    </Button>
                  );
                })}
              </Fragment>
            ))}
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              onSelect(null);
              onClose();
            }}
          >
            {gt`Unassigned`}
          </Button>
          {query.trim() ? (
            <Button disabled={busy || !canCreate} onClick={() => void createAndSelect()}>
              {gt`Create “${query.trim()}”`}
            </Button>
          ) : null}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
