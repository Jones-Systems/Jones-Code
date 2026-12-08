import { T, useGT } from "gt-react";
import { LayersIcon } from "lucide-react";
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  openPersonalWorkstreams,
  personalThreadKey,
  visiblePersonalWorkstreamId,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
  type PersonalWorkstreamsState,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { ComposerContextLabel } from "../../components/ComposerContextLabel";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { ComposerControl } from "../../components/chat/ComposerControl";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../components/ui/menu";
import { Separator } from "../../components/ui/separator";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { assignPersonalThread } from "../workstreams/personalThreadAssignmentMenu";
import { workstreamAssignDropHandlers } from "../workstreams/workstreamReferenceDrop";
import {
  findWorkstreamNameIconProject,
  useWorkstreamNameIconProjects,
} from "../workstreams/workstreamNameIconMenuImages";
import { availableComposerWorkstreams } from "./newThreadWorkstream";

const NO_WORKSTREAM = "";

function workstreamEnvironmentReady(state: PersonalWorkstreamsState, environmentId: EnvironmentId) {
  const environment = state.environments.find((entry) => entry.environmentId === environmentId);
  return environment?.confirmed === true && environment.status === "ready";
}

export function NewThreadWorkstreamPicker({
  environmentId,
  value,
  onChange,
  disabled,
  showContextDivider = false,
}: {
  environmentId: EnvironmentId;
  value: string | null;
  onChange: (value: string | null) => void;
  disabled: boolean;
  showContextDivider?: boolean;
}) {
  const { state } = usePersonalWorkstreams();
  const gt = useGT();
  const canAssign = workstreamEnvironmentReady(state, environmentId);
  if (!canAssign && value === null) return null;

  return (
    <WorkstreamPickerPill
      state={state}
      value={value}
      onChange={onChange}
      canAssign={canAssign}
      disabled={disabled}
      emptyAriaLabel={gt`Workstream for new thread`}
      showContextDivider={showContextDivider}
      constrainWidth
    />
  );
}

function resolveThreadWorkstreamPickerState(
  state: PersonalWorkstreamsState,
  controller: PersonalWorkstreamsController,
  thread: PersonalThreadRef,
  canOperate: boolean,
) {
  const threadKey = personalThreadKey(thread);
  const savedWorkstreamId = state.assignmentsByThreadKey.get(threadKey)?.workstreamId ?? null;
  const value = visiblePersonalWorkstreamId(state, thread);
  const canAssign =
    canOperate &&
    workstreamEnvironmentReady(state, thread.environmentId) &&
    controller.canAssign(thread);
  const isPending = state.pendingThreadKeys.has(threadKey);
  return { savedWorkstreamId, value, canAssign, isPending, visible: canAssign || value !== null };
}

export function useCanShowThreadWorkstreamPicker(
  thread: PersonalThreadRef | null,
  canOperate: boolean,
): boolean {
  const { state, controller } = usePersonalWorkstreams();
  return (
    thread !== null &&
    resolveThreadWorkstreamPickerState(state, controller, thread, canOperate).visible
  );
}

export function ThreadWorkstreamPicker({
  thread,
  canOperate,
  showContextDivider = false,
  constrainWidth = true,
}: {
  thread: PersonalThreadRef & Partial<Pick<EnvironmentThreadShell, "pinnedAt">>;
  canOperate: boolean;
  showContextDivider?: boolean;
  constrainWidth?: boolean;
}) {
  const { state, controller } = usePersonalWorkstreams();
  const gt = useGT();
  const { savedWorkstreamId, value, canAssign, isPending, visible } =
    resolveThreadWorkstreamPickerState(state, controller, thread, canOperate);
  if (!visible) return null;

  const onChange = (nextId: string | null) => {
    if (!canAssign || isPending || nextId === savedWorkstreamId) return;
    if (nextId === null) {
      void assignPersonalThread(controller, thread, null, null);
      return;
    }
    const target = availableComposerWorkstreams(openPersonalWorkstreams(state), Date.now()).find(
      ({ id }) => id === nextId,
    );
    if (target) void assignPersonalThread(controller, thread, target.id, target.name);
  };

  return (
    <WorkstreamPickerPill
      state={state}
      value={value}
      onChange={onChange}
      canAssign={canAssign}
      disabled={!canAssign || isPending}
      emptyAriaLabel={gt`Workstream for thread`}
      showContextDivider={showContextDivider}
      constrainWidth={constrainWidth}
    />
  );
}

function WorkstreamPickerPill({
  state,
  value,
  onChange,
  canAssign,
  disabled,
  emptyAriaLabel,
  showContextDivider,
  constrainWidth,
}: {
  state: PersonalWorkstreamsState;
  value: string | null;
  onChange: (value: string | null) => void;
  canAssign: boolean;
  disabled: boolean;
  emptyAriaLabel: string;
  showContextDivider: boolean;
  constrainWidth: boolean;
}) {
  const nameIconProjects = useWorkstreamNameIconProjects();
  const gt = useGT();
  const [menuOpenedAt, setMenuOpenedAt] = useState(Date.now);
  const options = canAssign
    ? availableComposerWorkstreams(openPersonalWorkstreams(state), menuOpenedAt)
    : [];

  const selected = state.workstreams.find(({ id }) => id === value);
  const selectedIconProject = findWorkstreamNameIconProject(nameIconProjects, selected);
  const label = selected?.name ?? (value === null ? gt`Workstream` : gt`Unavailable Workstream`);
  const menu = (
    <Menu
      onOpenChange={(open) => {
        if (open) setMenuOpenedAt(Date.now());
      }}
    >
      <MenuTrigger
        render={
          <ComposerControl size="xs" className="in-data-[workstream-assign-over]:text-foreground" />
        }
        className="min-w-0 shrink justify-start"
        aria-label={value === null ? emptyAriaLabel : gt`Workstream: ${{ label }}`}
        disabled={disabled}
        data-composer-context-control
      >
        {selectedIconProject ? (
          <ProjectFavicon project={selectedIconProject} className="size-3.5 shrink-0" />
        ) : (
          <LayersIcon aria-hidden />
        )}
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup value={value ?? NO_WORKSTREAM} onValueChange={(id) => onChange(id || null)}>
          <MenuRadioItem value={NO_WORKSTREAM} closeOnClick>
            <T>No Workstream</T>
          </MenuRadioItem>
          {options.map((workstream) => {
            const iconProject = findWorkstreamNameIconProject(nameIconProjects, workstream);
            return (
              <MenuRadioItem key={workstream.id} value={workstream.id} closeOnClick>
                {iconProject ? (
                  <ProjectFavicon project={iconProject} className="size-3.5 shrink-0" />
                ) : null}
                {workstream.name}
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );

  const assignDropHandlers = workstreamAssignDropHandlers({
    canDrop: (reference) =>
      !disabled &&
      canAssign &&
      availableComposerWorkstreams(openPersonalWorkstreams(state), Date.now()).some(
        ({ id }) => id === reference.id,
      ),
    assign: (reference) => onChange(reference.id),
  });
  return (
    <div
      className={`flex min-w-0 flex-initial items-center gap-1 ${constrainWidth ? "max-w-[38%]" : "max-w-full"}`}
    >
      {showContextDivider ? (
        <Separator orientation="vertical" className="mx-0.5 h-3.5!" data-composer-context-control />
      ) : null}
      <div
        className="flex min-w-0 max-w-full flex-initial items-center rounded-(--control-radius) data-[workstream-assign-over]:bg-accent/60 data-[workstream-assign-over]:ring-1 data-[workstream-assign-over]:ring-inset data-[workstream-assign-over]:ring-primary/70 forced-colors:data-[workstream-assign-over]:outline forced-colors:data-[workstream-assign-over]:outline-2 forced-colors:data-[workstream-assign-over]:-outline-offset-2 forced-colors:data-[workstream-assign-over]:outline-current"
        {...assignDropHandlers}
      >
        {menu}
      </div>
    </div>
  );
}
