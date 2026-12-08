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
  readonly organization: Pick<
    ReturnType<typeof useProjectPin>,
    "canPinProjectGroup" | "toggleProjectGroupPin" | "setProjectGroupArchived"
  >;
  readonly pinShortcut: string | null | undefined;
  readonly onOpenSettings: (project: SidebarProjectSnapshot) => void;
  readonly renderLabel: (item: Item, project: SidebarProjectSnapshot | undefined) => ReactNode;
  readonly optionProps?: (item: Item, project: SidebarProjectSnapshot | undefined) => OptionProps;
  readonly multiselectable?: boolean;
}) {
  const gt = useGT();
  const { canPinProjectGroup, toggleProjectGroupPin, setProjectGroupArchived } = organization;
  const pinnedKeys = query.trim()
    ? []
    : items.flatMap(({ value }) => {
        const project = groupsByKey.get(value);
        return project?.pinned && !project.isScratch ? [value] : [];
      });
  const draggableKeys = new Set(pinnedKeys.length >= 2 ? pinnedKeys : []);

  return (
    <>
      <PinnedProjectsDndProvider
        pinnedKeys={pinnedKeys}
        onReorder={(keys) => {
          const { projectOrder, setProjectOrder } = useUiStateStore.getState();
          setProjectOrder(mergePinnedProjectOrder(projectOrder, keys, groupsByKey));
        }}
      >
        <ComboboxList aria-multiselectable={multiselectable}>
          {(item: Item) => {
            const project = groupsByKey.get(item.value);
            const canOrganize = project !== undefined && canPinProjectGroup(project);
            const canDrag = draggableKeys.has(item.value);
            const renderOption = (dragHandle?: ReactNode) => (
              <ComboboxItem
                key={item.value}
                hideIndicator
                value={item}
                {...optionProps?.(item, project)}
                onPointerDownCapture={
                  canDrag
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
                {renderLabel(item, project)}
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
            return canDrag ? (
              <SortablePinnedProjectRow key={item.value} id={item.value} name={item.label}>
                {renderOption}
              </SortablePinnedProjectRow>
            ) : (
              renderOption()
            );
          }}
        </ComboboxList>
      </PinnedProjectsDndProvider>
      <HiddenProjectsSection
        projects={hiddenProjects}
        query={query}
        canArchive={canPinProjectGroup}
        onUnhide={(project) => setProjectGroupArchived(project, false)}
        onOpenSettings={onOpenSettings}
      />
    </>
  );
}
