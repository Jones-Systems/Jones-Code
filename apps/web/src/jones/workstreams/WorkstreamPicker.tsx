import { useMemo, useRef, useState } from "react";
import {
  openPersonalWorkstreams,
  personalThreadKey,
  personalWorkstreamClosedLifecycle,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import {
  Dialog,
  DialogDescription,
  DialogPopup,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { showPersonalFailure } from "./personalNotifications";
import { assignPersonalThreads } from "./personalThreadAssignmentMenu";

export function WorkstreamPicker({
  controller,
  thread,
  additionalThreads = [],
  canOperate = () => true,
  onClose,
}: {
  controller: PersonalWorkstreamsController;
  thread: PersonalThreadRef;
  additionalThreads?: readonly PersonalThreadRef[];
  canOperate?: () => boolean;
  onClose: () => void;
}) {
  const gt = useGT();
  const state = useAtomValue(controller.state);
  const projectGroups = useSidebarProjectGroups();
  const projectByKey = useMemo(
    () => new Map(projectGroups.map((group) => [group.projectKey, group])),
    [projectGroups],
  );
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
              ? gt("Move {count} threads to Workstream", { count: threads.length })
              : gt("Move to Workstream")}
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
          aria-label="Search Workstreams"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          maxLength={160}
        />
        <div className="grid gap-1 py-3">
          {openPersonalWorkstreams(state)
            .filter((item) => item.name.toLowerCase().includes(query.toLowerCase()))
            .map((item) => {
              const iconProject = item.nameIcon?.projectKey
                ? projectByKey.get(item.nameIcon.projectKey)
                : undefined;
              return (
                <Button
                  key={item.id}
                  variant="ghost"
                  className="justify-start gap-2"
                  disabled={busy || !canAssign()}
                  onClick={() => void choose(item.id)}
                >
                  {iconProject ? (
                    <ProjectFavicon project={iconProject} className="size-3.5 shrink-0" />
                  ) : null}
                  <span className="truncate">{item.name}</span>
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
