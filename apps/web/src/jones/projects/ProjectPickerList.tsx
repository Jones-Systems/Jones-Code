import { useGT } from "gt-react";
import { SettingsIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { ProjectRowActions } from "../../components/ProjectComboboxRow";
import { ProjectPinButton } from "../../components/ProjectPinButton";
import { Button } from "../../components/ui/button";
import { ComboboxItem, ComboboxList } from "../../components/ui/combobox";
import type { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { mergePinnedProjectOrder } from "../presentationOrder/projectOrder";
import {
  HiddenProjectsSection,
  PinnedProjectsDndProvider,
  ProjectHideButton,
  SortablePinnedProjectRow,
} from "./ProjectScopePopoverControls";

interface ProjectPickerItem {
  readonly value: string;
  readonly label: string;
}

type OptionProps = Pick<ComponentProps<typeof ComboboxItem>, "aria-selected" | "onContextMenu"> & {
  readonly "data-selected"?: undefined;
};

/** Item props a virtualized list adds to each option. */
type OptionPositionProps = Pick<
  ComponentProps<typeof ComboboxItem>,
  "index" | "aria-posinset" | "aria-setsize"
>;

type ProjectPickerOrganization = Pick<
  ReturnType<typeof useProjectPin>,
  "canPinProjectGroup" | "toggleProjectGroupPin" | "setProjectGroupArchived"
>;

/** Pinned rows that can be dragged into a new order; dragging needs two and no search. */
export function draggablePinnedProjectKeys(
  keys: readonly string[],
  groupsByKey: ReadonlyMap<string, SidebarProjectSnapshot>,
  query: string,
): readonly string[] {
  if (query.trim()) return [];
  return keys.filter((key) => {
    const project = groupsByKey.get(key);
    return project?.pinned === true && !project.isScratch;
  });
}

/** Saves a dragged pinned order into the shared project order. */
export function PinnedProjectPickerDnd({
  pinnedKeys,
  groupsByKey,
  children,
}: {
  readonly pinnedKeys: readonly string[];
  readonly groupsByKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  readonly children: ReactNode;
}) {
  return (
    <PinnedProjectsDndProvider
      pinnedKeys={pinnedKeys}
      onReorder={(keys) => {
        const { projectOrder, setProjectOrder } = useUiStateStore.getState();
        setProjectOrder(mergePinnedProjectOrder(projectOrder, keys, groupsByKey));
      }}
    >
      {children}
    </PinnedProjectsDndProvider>
  );
}

/**
 * One picker option with the shared organization controls: settings, hide, pin and, for a
 * draggable pinned row, a drag handle.
 */
export function ProjectPickerOption({
  value,
  sortableId,
  label,
  project,
  draggable,
  organization,
  pinShortcut,
  onOpenSettings,
  optionProps,
  positionProps,
  children,
}: {
  readonly value: unknown;
  /** The project scope key; a draggable row registers under it. */
  readonly sortableId: string;
  readonly label: string;
  readonly project: SidebarProjectSnapshot | undefined;
  readonly draggable: boolean;
  readonly organization: ProjectPickerOrganization;
  readonly pinShortcut: string | null | undefined;
  readonly onOpenSettings: (project: SidebarProjectSnapshot) => void;
  readonly optionProps?: OptionProps | undefined;
  readonly positionProps?: OptionPositionProps | undefined;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { canPinProjectGroup, toggleProjectGroupPin, setProjectGroupArchived } = organization;
  const canOrganize = project !== undefined && canPinProjectGroup(project);
  const renderOption = (dragHandle?: ReactNode) => (
    <ComboboxItem
      hideIndicator
      value={value}
      {...positionProps}
      {...optionProps}
      onPointerDownCapture={
        draggable
          ? (event) => {
              // Base UI cancels pointerdown before the handle's sensor can see it.
              if (
                event.target instanceof Element &&
                event.target.closest("[data-project-drag-handle]")
              ) {
                event.preventBaseUIHandler();
              }
            }
          : undefined
      }
    >
      {children}
      {project ? (
        <ProjectRowActions
          settings={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              tabIndex={-1}
              aria-hidden="true"
              title={gt`Project settings for ${{ name: project.displayName }}`}
              onPointerDown={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onOpenSettings(project);
              }}
            >
              <SettingsIcon className="size-3.5" />
            </Button>
          }
          hide={
            canOrganize && !project.pinned && !project.isScratch ? (
              <ProjectHideButton
                name={project.displayName}
                onHide={() => setProjectGroupArchived(project, true)}
              />
            ) : null
          }
          pin={
            canOrganize ? (
              <ProjectPinButton
                name={project.displayName}
                pinned={project.pinned}
                shortcutLabel={pinShortcut ?? null}
                onToggle={() => toggleProjectGroupPin(project)}
              />
            ) : null
          }
          dragHandle={dragHandle}
        />
      ) : null}
    </ComboboxItem>
  );
  return draggable ? (
    <SortablePinnedProjectRow id={sortableId} name={label}>
      {renderOption}
    </SortablePinnedProjectRow>
  ) : (
    renderOption()
  );
}

/** Shared organization controls for pickers with different selection behavior. */
export function ProjectPickerList<Item extends ProjectPickerItem>({
  items,
  groupsByKey,
  hiddenProjects,
  query,
  organization,
  pinShortcut,
  onOpenSettings,
  renderLabel,
  optionProps,
  multiselectable,
}: {
  readonly items: readonly Item[];
  readonly groupsByKey: ReadonlyMap<string, SidebarProjectSnapshot>;
  readonly hiddenProjects: readonly SidebarProjectSnapshot[];
  readonly query: string;
  readonly organization: ProjectPickerOrganization;
  readonly pinShortcut: string | null | undefined;
  readonly onOpenSettings: (project: SidebarProjectSnapshot) => void;
  readonly renderLabel: (item: Item, project: SidebarProjectSnapshot | undefined) => ReactNode;
  readonly optionProps?: (item: Item, project: SidebarProjectSnapshot | undefined) => OptionProps;
  readonly multiselectable?: boolean;
}) {
  const pinnedKeys = draggablePinnedProjectKeys(
    items.map(({ value }) => value),
    groupsByKey,
    query,
  );
  const draggableKeys = new Set(pinnedKeys.length >= 2 ? pinnedKeys : []);

  return (
    <>
      <PinnedProjectPickerDnd pinnedKeys={pinnedKeys} groupsByKey={groupsByKey}>
        <ComboboxList aria-multiselectable={multiselectable}>
          {(item: Item) => {
            const project = groupsByKey.get(item.value);
            return (
              <ProjectPickerOption
                key={item.value}
                value={item}
                sortableId={item.value}
                label={item.label}
                project={project}
                draggable={draggableKeys.has(item.value)}
                organization={organization}
                pinShortcut={pinShortcut}
                onOpenSettings={onOpenSettings}
                optionProps={optionProps?.(item, project)}
              >
                {renderLabel(item, project)}
              </ProjectPickerOption>
            );
          }}
        </ComboboxList>
      </PinnedProjectPickerDnd>
      <HiddenProjectsSection
        projects={hiddenProjects}
        query={query}
        canArchive={organization.canPinProjectGroup}
        onUnhide={(project) => organization.setProjectGroupArchived(project, false)}
        onOpenSettings={onOpenSettings}
      />
    </>
  );
}
