import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  AuthProvidersManageScope,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { GripVerticalIcon } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { toastManager } from "~/components/ui/toast";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { reorderProviderInstance } from "./providerOrder";

interface ProviderRow {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly explicitInstance: ProviderInstanceConfig | undefined;
  readonly isDefault: boolean;
}

interface Props<Row extends ProviderRow> {
  readonly environmentId: EnvironmentId;
  readonly rows: readonly Row[];
  readonly readOnly: boolean;
  readonly renderRow: (row: Row) => ReactNode;
}

export function SortableProviderRows<Row extends ProviderRow>(props: Props<Row>) {
  return <EnvironmentProviderRows key={props.environmentId} {...props} />;
}

function EnvironmentProviderRows<Row extends ProviderRow>({
  environmentId,
  rows,
  readOnly,
  renderRow,
}: Props<Row>) {
  const { providerInstances } = useEnvironmentSettings(environmentId);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const pending = useRef(false);
  const mounted = useRef(true);
  const [saving, setSaving] = useState(false);
  const [optimistic, setOptimistic] = useState<{
    base: typeof providerInstances;
    next: typeof providerInstances;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fence asynchronous provider reorder responses to the lifetime of the mounted settings list.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const instances = optimistic?.base === providerInstances ? optimistic.next : providerInstances;
  const rank = new Map(Object.keys(instances).map((id, index) => [id, index]));
  const groups = new Map<ProviderDriverKind, Row[]>();
  for (const row of rows) {
    const group = groups.get(row.driver) ?? [];
    group.push(row);
    groups.set(row.driver, group);
  }
  const pinned = (row: Row) =>
    row.isDefault || row.instanceId === defaultInstanceIdForDriver(row.driver);
  const reorder = async ({ active, over }: DragEndEvent) => {
    if (readOnly || !canManage || pending.current || over === null) return;
    const next = reorderProviderInstance(instances, String(active.id), String(over.id));
    if (next === instances) return;
    pending.current = true;
    setSaving(true);
    setOptimistic({ base: providerInstances, next });
    try {
      const result = await persist({
        environmentId,
        input: { patch: { providerInstances: next } },
      });
      pending.current = false;
      if (mounted.current) setSaving(false);
      if (!mounted.current) return;
      if (result._tag === "Failure") {
        setOptimistic(null);
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not reorder providers",
            description: error instanceof Error ? error.message : "The settings update failed.",
          });
        }
      }
    } catch (error) {
      pending.current = false;
      if (mounted.current) {
        setSaving(false);
        setOptimistic(null);
        toastManager.add({
          type: "error",
          title: "Could not reorder providers",
          description: error instanceof Error ? error.message : "The settings update failed.",
        });
      }
    }
  };
  // Rows and non-empty drag groups are direct children, so each boundary gets one hairline: an
  // empty drag group or a per-driver wrapper would otherwise stack a second divider.
  return (
    <div className="divide-y divide-border/50" aria-busy={saving}>
      {[...groups].map(([driver, group]) => {
        const defaults = group.filter(pinned);
        const customs = group
          .filter((row) => !pinned(row))
          .sort(
            (a, b) => (rank.get(a.instanceId) ?? Infinity) - (rank.get(b.instanceId) ?? Infinity),
          );
        return (
          <Fragment key={driver}>
            {defaults.map((row) => (
              <div key={row.instanceId}>{renderRow(row)}</div>
            ))}
            {customs.length > 0 ? (
              <ProviderDragGroup
                rows={customs}
                disabled={readOnly || !canManage || saving || customs.length < 2}
                onDragEnd={(event) => void reorder(event)}
                renderRow={renderRow}
              />
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}

function ProviderDragGroup<Row extends ProviderRow>({
  rows,
  disabled,
  onDragEnd,
  renderRow,
}: {
  readonly rows: readonly Row[];
  readonly disabled: boolean;
  readonly onDragEnd: (event: DragEndEvent) => void;
  readonly renderRow: (row: Row) => ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={onDragEnd}
    >
      <SortableContext
        items={rows.map((row) => row.instanceId)}
        strategy={verticalListSortingStrategy}
      >
        {/* A real parent keeps restrictToParentElement bounded to this driver's rows. */}
        <div className="divide-y divide-border/50">
          {rows.map((row) => (
            <SortableProviderRow key={row.instanceId} row={row} disabled={disabled}>
              {renderRow(row)}
            </SortableProviderRow>
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}

function SortableProviderRow({
  row,
  disabled,
  children,
}: {
  readonly row: ProviderRow;
  readonly disabled: boolean;
  readonly children: ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: row.instanceId, disabled });
  const label = row.explicitInstance?.displayName?.trim() || String(row.driver);
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={
        isDragging
          ? "group/provider-reorder relative z-10 bg-background shadow-md"
          : "group/provider-reorder relative"
      }
    >
      {children}
      {!disabled && (
        <button
          type="button"
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          data-provider-reorder-handle=""
          aria-label={`Reorder ${label}`}
          // The handle sits in the row's start padding and appears on hover or focus, so resting
          // rows align with the pinned defaults above them.
          className="absolute start-0.5 top-1/2 z-10 flex h-8 w-3 -translate-y-1/2 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground/70 opacity-0 outline-none transition-opacity group-hover/provider-reorder:opacity-100 group-focus-within/provider-reorder:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing pointer-coarse:opacity-100 sm:start-1 motion-reduce:transition-none"
        >
          <GripVerticalIcon aria-hidden className="size-3.5" />
        </button>
      )}
    </div>
  );
}
