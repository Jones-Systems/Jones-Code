import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { T, useGT } from "gt-react";
import { CheckIcon, FolderIcon, ListFilterIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useReducer,
  useRef,
  useState,
} from "react";

import { ProjectEnvironmentBadge } from "../../components/ProjectEnvironmentBadge";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { isProjectPinShortcut } from "../../components/ProjectPinButton";
import { reduceSidebarProjectScopeMenuState } from "../../components/Sidebar.logic";
import {
  useVirtualizedCombobox,
  VirtualizedComboboxList,
} from "../../components/VirtualizedComboboxList";
import { SidebarHeaderIconButton } from "../../components/sidebar/SidebarThreadHeader";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../../components/ui/combobox";
import { TooltipScrollDismissArea } from "../../components/ui/tooltip";
import { useProjectPin } from "../../hooks/useProjectGroupUpdate";
import { shortcutLabelForCommand } from "../../keybindings";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { HiddenProjectsSection } from "./ProjectScopePopoverControls";
import {
  draggablePinnedProjectKeys,
  PinnedProjectPickerDnd,
  ProjectPickerOption,
} from "./ProjectPickerList";

const ALL_PROJECTS_SCOPE_VALUE = "all";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function ProjectScopeRowIcon(props: {
  readonly isSelected: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
        </span>
      ) : null}
    </span>
  );
}

interface SidebarProjectScopePickerProps {
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  readonly hiddenProjects: readonly SidebarProjectSnapshot[];
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
}

/**
 * Jones's sidebar project filter. It ports upstream's isolated, virtualized scope menu: open and
 * search state live here and offscreen rows never mount, so opening or filtering never
 * re-renders thread rows. Jones keeps its filter label, a separate Add project header button
 * instead of an Add project row, and the hide, hidden-projects and pinned-drag controls.
 */
export function SidebarProjectScopePicker({
  triggerRef,
  scopeGroups,
  scopedProjectGroups,
  hiddenProjects,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenProjectSettings,
}: SidebarProjectScopePickerProps) {
  const gt = useGT();
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = menuState.open || popupMounted;
  const filter = useComboboxFilter();
  const projectOrganization = useProjectPin();
  const { canPinProjectGroup, toggleProjectGroupPin } = projectOrganization;
  const combobox = useVirtualizedCombobox();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);

  // String keys stay available while closed so Base UI tracks the selected index before open
  // without building row maps. Pin and drag-reorder updates show at once while open.
  const keys: readonly string[] = [
    ALL_PROJECTS_SCOPE_VALUE,
    ...scopeGroups.map((project) => project.projectKey),
  ];
  const projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot> = hasPopupContent
    ? new Map(scopeGroups.map((project) => [project.projectKey, project] as const))
    : EMPTY_PROJECT_GROUP_MAP;
  const projectScopeKeySet: ReadonlySet<string> = hasPopupContent
    ? new Set(projectScopeKeys)
    : EMPTY_STRING_SET;

  const selectedKey =
    projectScopeKeys.length > 1
      ? null
      : (keys.find((key) => key === (projectScopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
        ALL_PROJECTS_SCOPE_VALUE);
  const initialSelectedIndex =
    hasPopupContent && projectScopeKeys.length > 0 ? keys.indexOf(projectScopeKeys[0]!) : -1;

  const query = hasPopupContent ? menuState.query.trim() : "";
  const filteredKeys: readonly string[] =
    query.length === 0
      ? keys
      : keys.filter((key) => {
          const project = projectGroupByScopeKey.get(key);
          return project !== undefined && filter.contains(project.displayName, query);
        });

  const pinnedKeys = hasPopupContent
    ? draggablePinnedProjectKeys(filteredKeys, projectGroupByScopeKey, menuState.query)
    : [];
  const draggableKeys: ReadonlySet<string> = new Set(pinnedKeys.length >= 2 ? pinnedKeys : []);

  const labelForKey = (key: string) => {
    if (key === ALL_PROJECTS_SCOPE_VALUE) return gt`All projects`;
    return projectGroupByScopeKey.get(key)?.displayName ?? key;
  };

  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;

  const openSettings = (projectGroup: SidebarProjectSnapshot) => {
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "project-settings-opened" });
    onOpenProjectSettings(projectGroup);
  };
  const handleProjectSettings = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    openSettings(projectGroup);
  };

  const listExtraData = {
    projectScopeKeys,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    scopeGroups,
    draggableKeys,
  };

  return (
    <Combobox
      items={keys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) {
          suppressNextScopeChangeRef.current = false;
          setPopupMounted(true);
        }
        if (!open) combobox.clearHighlight();
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(menuState.open, key, eventDetails);
      }}
      value={selectedKey}
      onValueChange={(key, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!key) return;
        if (key === ALL_PROJECTS_SCOPE_VALUE) {
          onSetProjectScopeKeys([]);
        } else if (eventDetails.event instanceof MouseEvent && eventDetails.event.shiftKey) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          onToggleProjectScopeKey(key);
        } else {
          onSetProjectScopeKeys([key]);
        }
      }}
    >
      <ComboboxTrigger
        ref={triggerRef}
        render={
          <SidebarHeaderIconButton
            label={
              scopedProjectGroups.length > 0
                ? gt`Filter threads by project: ${{
                    projects: scopedProjectGroups.map((project) => project.displayName).join(", "),
                  }}`
                : gt`Filter threads by project`
            }
          />
        }
      >
        {scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon project={project} className="size-3.5" />
              </span>
            ))}
          </span>
        ) : scopedProjectGroups[0] ? (
          <span className="flex shrink-0">
            <ProjectFavicon project={scopedProjectGroups[0]} className="size-4" />
          </span>
        ) : (
          <ListFilterIcon className="size-4" />
        )}
      </ComboboxTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={menuState.query}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const scopeKey = combobox.getHighlightedKey();
            const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
            // The thread pin shortcut pins the highlighted project here.
            if (
              project &&
              canPinProjectGroup(project) &&
              isProjectPinShortcut(event, keybindings)
            ) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(project);
              return;
            }
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.shiftKey && event.key === "Enter") {
              if (!project) return;
              event.preventDefault();
              onToggleProjectScopeKey(project.projectKey);
              return;
            }
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
              return;
            }
            if (project) handleProjectSettings(event, project);
          }}
          onChange={(event) => {
            dispatchMenu({ type: "query-changed", query: event.target.value });
          }}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <PinnedProjectPickerDnd pinnedKeys={pinnedKeys} groupsByKey={projectGroupByScopeKey}>
          <VirtualizedComboboxList
            items={filteredKeys}
            controller={combobox}
            extraData={listExtraData}
            initialSelectedIndex={initialSelectedIndex}
            searchQuery={menuState.query}
            aria-multiselectable
            renderItem={(key, index) => {
              const label = labelForKey(key);
              const project = projectGroupByScopeKey.get(key);
              const isSelected = project
                ? projectScopeKeySet.has(key)
                : projectScopeKeys.length === 0;
              return (
                <ProjectPickerOption
                  key={key}
                  value={key}
                  sortableId={key}
                  label={label}
                  project={project}
                  draggable={draggableKeys.has(key)}
                  organization={projectOrganization}
                  pinShortcut={pinShortcutLabel}
                  onOpenSettings={openSettings}
                  positionProps={{
                    index,
                    "aria-posinset": index + 1,
                    "aria-setsize": filteredKeys.length,
                  }}
                  optionProps={{
                    "aria-selected": isSelected,
                    // The icon badge marks selection; Base UI's single value would shade one row.
                    "data-selected": undefined,
                    onContextMenu: (event) => {
                      if (project) handleProjectSettings(event, project);
                    },
                  }}
                >
                  <ProjectScopeRowIcon isSelected={isSelected}>
                    {project ? (
                      <ProjectFavicon project={project} className="size-4 shrink-0" defer />
                    ) : (
                      <FolderIcon className="size-4 shrink-0" />
                    )}
                  </ProjectScopeRowIcon>
                  <span className="min-w-0 truncate text-sm">{label}</span>
                  {project && showProjectEnvironments ? (
                    <ProjectEnvironmentBadge
                      group={project}
                      primaryEnvironmentId={primaryEnvironmentId}
                      machineByEnvironmentId={environmentMachineById}
                    />
                  ) : null}
                  {project ? null : (
                    // Keeps "All projects" as tall as the project rows.
                    <span className="ml-auto size-7 shrink-0 sm:size-6" />
                  )}
                </ProjectPickerOption>
              );
            }}
          />
        </PinnedProjectPickerDnd>
        {hasPopupContent ? (
          <HiddenProjectsSection
            projects={hiddenProjects}
            query={menuState.query}
            canArchive={canPinProjectGroup}
            onUnhide={(project) => projectOrganization.setProjectGroupArchived(project, false)}
            onOpenSettings={openSettings}
          />
        ) : null}
      </ComboboxPopup>
    </Combobox>
  );
}
