import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisVerticalIcon,
  EyeIcon,
  EyeOffIcon,
  SettingsIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { Button } from "../../components/ui/button";
import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

export function PinnedProjectsDndProvider({
  pinnedKeys,
  onReorder,
  children,
}: {
  readonly pinnedKeys: readonly string[];
  readonly onReorder: (nextKeys: readonly string[]) => void;
  readonly children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 4 },
    }),
  );

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const from = pinnedKeys.indexOf(String(active.id));
    const to = pinnedKeys.indexOf(String(over.id));
    if (from === -1 || to === -1) return;
    onReorder(arrayMove([...pinnedKeys], from, to));
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis]}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={[...pinnedKeys]} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

export function SortablePinnedProjectRow({
  id,
  name,
  children,
}: {
  readonly id: string;
  readonly name: string;
  readonly children: (dragHandle: ReactNode) => ReactNode;
}) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  const dragHandle = (
    <button
      type="button"
      ref={setActivatorNodeRef}
      data-project-drag-handle=""
      aria-label={gt`Drag to reorder ${{ name }}`}
      className="inline-flex size-6 shrink-0 touch-none cursor-grab items-center justify-center rounded-sm text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground active:cursor-grabbing"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      {...attributes}
      {...listeners}
      onPointerDown={(event) => {
        // dnd-kit rejects a canceled pointerdown. Start its sensor first, then
        // suppress focus and the compatibility mouseup that can select an option.
        listeners?.onPointerDown?.(event);
        event.preventDefault();
      }}
      tabIndex={-1}
    >
      <EllipsisVerticalIcon className="size-3.5" aria-hidden />
    </button>
  );

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
      }}
      className={cn(isDragging && "relative z-20 opacity-90")}
    >
      {children(dragHandle)}
    </div>
  );
}

export function ProjectHideButton({
  name,
  onHide,
}: {
  readonly name: string;
  readonly onHide: () => void;
}) {
  const gt = useGT();
  return (
    <span className="flex opacity-0 in-data-highlighted:opacity-100 pointer-coarse:opacity-100">
      <Button
        size="icon-xs"
        variant="ghost-muted"
        tabIndex={-1}
        aria-hidden="true"
        title={gt`Hide ${{ name }} (keeps threads)`}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onHide();
        }}
      >
        <EyeOffIcon className="size-3.5" />
      </Button>
    </span>
  );
}

export function HiddenProjectsSection({
  projects,
  query,
  canArchive,
  onUnhide,
  onOpenSettings,
}: {
  readonly projects: readonly SidebarProjectSnapshot[];
  readonly query: string;
  readonly canArchive: (project: SidebarProjectSnapshot) => boolean;
  readonly onUnhide: (project: SidebarProjectSnapshot) => void;
  readonly onOpenSettings: (project: SidebarProjectSnapshot) => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const needle = query.trim().toLowerCase();
  const matchingProjects = needle
    ? projects.filter((project) => project.displayName.toLowerCase().includes(needle))
    : projects;

  if (matchingProjects.length === 0) return null;

  const isExpanded = expanded || needle.length > 0;

  return (
    <div className="border-t border-border/60 px-1.5 py-1">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setExpanded((current) => !current);
        }}
        aria-expanded={isExpanded}
      >
        {isExpanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden />
        )}
        <span className="truncate">
          {gt`Hidden projects (${{ count: matchingProjects.length }})`}
        </span>
      </button>
      {isExpanded ? (
        <div className="mt-0.5 max-h-40 space-y-0.5 overflow-y-auto">
          {matchingProjects.map((project) => (
            <div
              key={project.projectKey}
              className="group/hidden flex items-center gap-2 rounded-sm px-1.5 py-1 text-sm text-muted-foreground hover:bg-accent/50 hover:text-foreground"
            >
              <ProjectFavicon project={project} className="size-3.5 shrink-0 opacity-75" />
              <span className="min-w-0 flex-1 truncate">{project.displayName}</span>
              <span className="flex shrink-0 items-center gap-0.5">
                {canArchive(project) ? (
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    title={gt`Unhide ${{ name: project.displayName }}`}
                    aria-label={gt`Unhide ${{ name: project.displayName }}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      onUnhide(project);
                    }}
                  >
                    <EyeIcon className="size-3.5" />
                  </Button>
                ) : null}
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  title={gt`Project settings for ${{ name: project.displayName }}`}
                  aria-label={gt`Project settings for ${{ name: project.displayName }}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onOpenSettings(project);
                  }}
                >
                  <SettingsIcon className="size-3.5" />
                </Button>
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
