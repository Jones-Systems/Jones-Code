import { LayersIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { useGT } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadProfileId } from "@t3tools/client-runtime/jones/sidebarProfiles";
import {
  environmentSupportsPersonalAlwaysShow,
  isPersonalThreadAlwaysShow,
  openPersonalWorkstreams,
  personalThreadKey,
  visiblePersonalWorkstreamId,
  type PersonalThreadRef,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { ComposerContextLabel } from "../../components/ComposerContextLabel";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useComposerDraftStore, type DraftId } from "../../composerDraftStore";
import { ComposerControl } from "../../components/chat/ComposerControl";
import { useComposerMenuProps } from "../../components/chat/composerEventScope";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../../components/ui/menu";
import { Separator } from "../../components/ui/separator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { usePersonalWorkstreams } from "../../state/workstreamsPersonal";
import { readDraftProfileId } from "../sidebarProfiles/draftProfile";
import { draftProfileId } from "../sidebarProfiles/filter";
import { useSidebarProfiles } from "../sidebarProfiles/state";
import { createWorkstreamsIn } from "../sidebarProfiles/workstreamMembership";
import { togglePersonalThreadAlwaysShow } from "../workstreams/personalAlwaysShowAction";
import { assignPersonalThread } from "../workstreams/personalThreadAssignmentMenu";
import { DraftWorkstreamPicker, WorkstreamPicker } from "../workstreams/WorkstreamPicker";
import { workstreamAssignDropHandlers } from "../workstreams/workstreamReferenceDrop";
import {
  findWorkstreamNameIconProject,
  useWorkstreamNameIconProjects,
} from "../workstreams/workstreamNameIconMenuImages";
import { availableComposerWorkstreams } from "./newThreadWorkstream";
import { groupComposerWorkstreams } from "./workstreamGroups";
import { WorkstreamRadioItems } from "./WorkstreamRadioItems";
import {
  useComposerWorkstreamStyle,
  type ComposerWorkstreamStyle,
} from "./composerWorkstreamStyle";

const NO_WORKSTREAM = "";

export function NewThreadWorkstreamPicker({
  draftId,
  environmentId,
  value,
  onChange,
  alwaysShow,
  onAlwaysShowChange,
  disabled,
}: {
  /** The draft's sidebar profile leads the list, and a Workstream created here joins it. */
  draftId: DraftId;
  environmentId: EnvironmentId;
  value: string | null;
  onChange: (value: string | null) => void;
  alwaysShow: boolean;
  onAlwaysShowChange: (alwaysShow: boolean) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const { state, controller } = usePersonalWorkstreams();
  const profiles = useSidebarProfiles();
  const draft = useComposerDraftStore((store) => store.draftThreadsByThreadKey[draftId]);
  const style = useComposerWorkstreamStyle();
  const environment = state.environments.find((entry) => entry.environmentId === environmentId);
  const canAssign = environment?.confirmed === true && environment.status === "ready";
  const showAlwaysShow =
    environmentSupportsPersonalAlwaysShow(state, environmentId) &&
    typeof controller.setAlwaysShow === "function";
  if (!canAssign && value === null && !showAlwaysShow) return null;
  return (
    <WorkstreamPickerPill
      state={state}
      controller={createWorkstreamsIn(controller, () => readDraftProfileId(draftId))}
      profileId={draft ? draftProfileId(profiles, draft) : null}
      value={value}
      radioValue={value ?? NO_WORKSTREAM}
      onChange={onChange}
      canAssign={canAssign}
      disabled={disabled || (!canAssign && value === null)}
      emptyAriaLabel={gt`Workstream for new thread`}
      showContextDivider={style === "subtle"}
      inlineStyle={style}
      trailingControl={
        showAlwaysShow ? (
          <AlwaysShowControl
            alwaysShow={alwaysShow}
            disabled={disabled || !canAssign}
            onToggle={() => onAlwaysShowChange(!alwaysShow)}
          />
        ) : null
      }
    />
  );
}

export function ThreadWorkstreamPicker({
  thread,
  canOperate,
}: {
  thread: PersonalThreadRef & Partial<Pick<EnvironmentThreadShell, "pinnedAt" | "settledOverride">>;
  canOperate: boolean;
}) {
  const gt = useGT();
  const { state, controller } = usePersonalWorkstreams();
  const style = useComposerWorkstreamStyle();
  const profiles = useSidebarProfiles();
  const threadKey = personalThreadKey(thread);
  const savedWorkstreamId = state.assignmentsByThreadKey.get(threadKey)?.workstreamId ?? null;
  const value = visiblePersonalWorkstreamId(state, thread);
  const environment = state.environments.find(
    (entry) => entry.environmentId === thread.environmentId,
  );
  const envReady = environment?.confirmed === true && environment.status === "ready";
  const canAssign = canOperate && envReady && controller.canAssign(thread);
  const isPending = state.pendingThreadKeys.has(threadKey);
  const supportsAlwaysShow =
    environmentSupportsPersonalAlwaysShow(state, thread.environmentId) &&
    typeof controller.setAlwaysShow === "function";
  const isAlwaysShow = isPersonalThreadAlwaysShow(state, thread);
  const isAlwaysShowPending = state.pendingAlwaysShowThreadKeys?.has(threadKey) === true;
  const showAlwaysShow = supportsAlwaysShow && (canOperate || isAlwaysShow);
  const canToggleAlwaysShow = canOperate && envReady && supportsAlwaysShow && !isAlwaysShowPending;
  if (!canAssign && value === null && !showAlwaysShow) return null;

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
      controller={controller}
      profileId={threadProfileId(profiles, state, thread)}
      thread={thread}
      canOperate={canOperate}
      value={value}
      radioValue={savedWorkstreamId ?? NO_WORKSTREAM}
      removeSavedLabel={value === null && savedWorkstreamId !== null}
      onChange={onChange}
      canAssign={canAssign}
      disabled={!canAssign || isPending}
      emptyAriaLabel={gt`Workstream for thread`}
      showContextDivider={style === "subtle"}
      inlineStyle={style}
      trailingControl={
        showAlwaysShow ? (
          <AlwaysShowControl
            alwaysShow={isAlwaysShow}
            disabled={!canToggleAlwaysShow}
            onToggle={() => {
              void togglePersonalThreadAlwaysShow({
                controller,
                thread,
                alwaysShow: !isAlwaysShow,
                isSettled: thread.settledOverride === "settled",
              });
            }}
          />
        ) : null
      }
    />
  );
}

function AlwaysShowControl({
  alwaysShow,
  disabled,
  onToggle,
}: {
  alwaysShow: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ComposerControl
            data-composer-always-show
            data-composer-context-control
            aria-label={alwaysShow ? gt`Always show thread: on` : gt`Always show thread: off`}
            aria-pressed={alwaysShow}
            disabled={disabled}
            className="min-w-6 px-1.5 font-normal text-foreground/55 aria-pressed:bg-black/15 aria-pressed:text-foreground/90 aria-pressed:hover:bg-black/20"
            onClick={disabled ? undefined : onToggle}
          />
        }
      >
        AS
      </TooltipTrigger>
      <TooltipPopup>
        {alwaysShow
          ? gt`Always show: on. Keeps this thread visible even when the Workstream is collapsed.`
          : gt`Always show: off. Click to keep this thread visible even when the Workstream is collapsed.`}
      </TooltipPopup>
    </Tooltip>
  );
}

function WorkstreamPickerPill({
  state,
  controller,
  profileId,
  thread,
  canOperate = true,
  value,
  radioValue,
  removeSavedLabel = false,
  onChange,
  canAssign,
  disabled,
  emptyAriaLabel,
  showContextDivider,
  inlineStyle,
  trailingControl,
}: {
  state: ReturnType<typeof usePersonalWorkstreams>["state"];
  controller: ReturnType<typeof usePersonalWorkstreams>["controller"];
  /** The profile whose Workstreams come first. */
  profileId: string | null;
  thread?: PersonalThreadRef;
  canOperate?: boolean;
  value: string | null;
  radioValue: string;
  removeSavedLabel?: boolean;
  onChange: (value: string | null) => void;
  canAssign: boolean;
  disabled: boolean;
  emptyAriaLabel: string;
  showContextDivider: boolean;
  inlineStyle: ComposerWorkstreamStyle;
  trailingControl?: ReactNode;
}) {
  const gt = useGT();
  const composerMenuProps = useComposerMenuProps();
  const nameIconProjects = useWorkstreamNameIconProjects();
  const [menuOpenedAt, setMenuOpenedAt] = useState(Date.now);
  const [pickerOpen, setPickerOpen] = useState(false);
  const options = canAssign
    ? availableComposerWorkstreams(openPersonalWorkstreams(state), menuOpenedAt)
    : [];
  const { profileIdByWorkstreamId } = useSidebarProfiles();
  const groups = groupComposerWorkstreams(options, profileIdByWorkstreamId, profileId);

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
          <ComposerControl
            size="sm"
            className={cn(
              "in-data-[workstream-assign-over]:text-foreground in-data-[workstream-assign-over]:bg-transparent!",
              "h-7 gap-1.5 px-2 text-xs font-normal hover:bg-accent hover:text-foreground sm:text-xs [&_[data-composer-label]]:leading-none",
              inlineStyle === "pill" && "bg-accent/55 text-foreground/85",
              inlineStyle === "subtle" &&
                (value === null
                  ? "text-foreground/70 dark:text-muted-foreground"
                  : "text-foreground/85"),
            )}
          />
        }
        className="min-w-0 shrink justify-start"
        aria-label={value === null ? emptyAriaLabel : gt`Workstream: ${{ label }}`}
        disabled={disabled}
        data-composer-context-control
      >
        {selectedIconProject ? (
          <ProjectFavicon project={selectedIconProject} className="size-3.5 shrink-0" />
        ) : (
          <LayersIcon aria-hidden className="size-3.5 shrink-0 text-inherit" />
        )}
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </MenuTrigger>
      <MenuPopup align="start" {...composerMenuProps}>
        <MenuItem onClick={() => setPickerOpen(true)}>
          <span aria-hidden className="w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{gt`Search or create Workstream…`}</span>
        </MenuItem>
        <MenuRadioGroup value={radioValue} onValueChange={(id) => onChange(id || null)}>
          {groups.map((group, index) => (
            <Fragment key={group[0]!.id}>
              {index > 0 ? <MenuSeparator /> : null}
              <WorkstreamRadioItems workstreams={group} nameIconProjects={nameIconProjects} />
            </Fragment>
          ))}
          <MenuSeparator />
          <MenuRadioItem value={NO_WORKSTREAM} closeOnClick>
            <span className="flex min-w-0 items-center gap-2">
              <span className="flex w-3.5 shrink-0 items-center justify-center">
                <MenuRadioItemIndicator />
              </span>
              <span className="min-w-0 flex-1 truncate">
                {removeSavedLabel ? gt`Remove saved Workstream` : gt`Unassigned`}
              </span>
            </span>
          </MenuRadioItem>
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );

  const assignDropHandlers = workstreamAssignDropHandlers({
    mode: "inline",
    canDrop: (reference) =>
      !disabled &&
      canAssign &&
      availableComposerWorkstreams(openPersonalWorkstreams(state), Date.now()).some(
        ({ id }) => id === reference.id,
      ),
    assign: (reference) => onChange(reference.id),
  });
  return (
    <div className="me-2 flex min-w-0 max-w-[38%] flex-initial items-center gap-1">
      {showContextDivider ? (
        <Separator orientation="vertical" className="mx-0.5 h-3.5!" data-composer-context-control />
      ) : null}
      <div
        className="flex min-w-0 max-w-full flex-initial items-center rounded-(--control-radius) data-[workstream-assign-over]:bg-accent/60 data-[workstream-assign-over]:ring-1 data-[workstream-assign-over]:ring-inset data-[workstream-assign-over]:ring-primary/70 forced-colors:data-[workstream-assign-over]:outline forced-colors:data-[workstream-assign-over]:outline-2 forced-colors:data-[workstream-assign-over]:-outline-offset-2 forced-colors:data-[workstream-assign-over]:outline-current"
        {...assignDropHandlers}
      >
        {menu}
      </div>
      {trailingControl}
      {pickerOpen ? (
        thread ? (
          <WorkstreamPicker
            controller={controller}
            nameIconProjects={nameIconProjects}
            thread={thread}
            canOperate={() => canOperate}
            onClose={() => setPickerOpen(false)}
          />
        ) : (
          <DraftWorkstreamPicker
            controller={controller}
            groups={groups}
            canCreate={state.canCreate}
            nameIconProjects={nameIconProjects}
            onSelect={onChange}
            onClose={() => setPickerOpen(false)}
          />
        )
      ) : null}
    </div>
  );
}
