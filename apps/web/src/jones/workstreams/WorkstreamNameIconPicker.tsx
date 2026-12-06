import { ImageIcon } from "lucide-react";
import { useId } from "react";
import { ProjectFavicon, type ProjectFaviconProject } from "../../components/ProjectFavicon";
import {
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
} from "../../components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import {
  dedupeWorkstreamNameIconProjects,
  partitionWorkstreamNameIconProjects,
} from "./workstreamNameIconList";

export type WorkstreamNameIconProject = ProjectFaviconProject & {
  readonly projectKey: string;
  readonly displayName: string;
};

function ProjectLabel({ project }: { project: WorkstreamNameIconProject }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <ProjectFavicon project={project} className="size-3.5 shrink-0" />
      <span className="min-w-0 wrap-anywhere">{project.displayName}</span>
    </span>
  );
}

export function WorkstreamNameIconMenu({
  projects,
  value,
  onChange,
  unavailableReason,
}: {
  projects: readonly WorkstreamNameIconProject[];
  value: string | null;
  onChange: (value: string | null) => void;
  unavailableReason?: string | undefined;
}) {
  const { primary, overflow } = partitionWorkstreamNameIconProjects(projects, value);
  return (
    <MenuSub>
      <MenuSubTrigger
        disabled={unavailableReason !== undefined}
        aria-label="Change icon"
        aria-description={unavailableReason}
      >
        <ImageIcon aria-hidden />
        <span>
          Change icon
          {unavailableReason ? (
            <span className="block max-w-48 text-xs text-muted-foreground">
              {unavailableReason}
            </span>
          ) : null}
        </span>
      </MenuSubTrigger>
      <MenuSubPopup className="max-w-[min(20rem,var(--available-width))]">
        <MenuRadioGroup
          aria-label="Workstream icon"
          value={value ?? ""}
          onValueChange={(key: string) => {
            const next = key || null;
            if (!unavailableReason && next !== value) onChange(next);
          }}
        >
          <MenuRadioItem value="" closeOnClick>
            <span className="flex items-center justify-between gap-3">
              None <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
          {primary.map((project) => (
            <MenuRadioItem key={project.projectKey} value={project.projectKey} closeOnClick>
              <span className="flex items-center justify-between gap-3">
                <ProjectLabel project={project} />
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
          {overflow.length > 0 ? (
            <>
              <MenuSeparator />
              <MenuSub>
                <MenuSubTrigger aria-label="More projects">
                  <span>More projects…</span>
                </MenuSubTrigger>
                <MenuSubPopup className="max-w-[min(20rem,var(--available-width))]">
                  {overflow.map((project) => (
                    <MenuRadioItem
                      key={project.projectKey}
                      value={project.projectKey}
                      closeOnClick
                    >
                      <span className="flex items-center justify-between gap-3">
                        <ProjectLabel project={project} />
                        <MenuRadioItemIndicator />
                      </span>
                    </MenuRadioItem>
                  ))}
                </MenuSubPopup>
              </MenuSub>
            </>
          ) : null}
        </MenuRadioGroup>
      </MenuSubPopup>
    </MenuSub>
  );
}

export function WorkstreamNameIconPicker({
  projects,
  value,
  onChange,
  disabled,
}: {
  projects: readonly WorkstreamNameIconProject[];
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
}) {
  const labelId = useId();
  const dedupedProjects = dedupeWorkstreamNameIconProjects(projects, value);
  const selection = dedupedProjects.find(({ projectKey }) => projectKey === value);
  return (
    <div className="@container/name-icon flex min-w-0 items-center justify-between gap-2">
      <span
        id={labelId}
        className="shrink-0 text-xs text-muted-foreground @max-[8rem]/name-icon:sr-only"
      >
        Icon
      </span>
      <Select
        value={value ?? ""}
        onValueChange={(key) => onChange(key || null)}
        disabled={disabled}
      >
        <SelectTrigger
          aria-labelledby={labelId}
          size="compact"
          valueSizing
          className="ms-auto min-w-0"
        >
          <SelectValue className="min-w-0 !flex-auto">
            {selection ? (
              <ProjectLabel project={selection} />
            ) : value ? (
              "Unavailable project"
            ) : (
              <>
                <span className="@max-[8rem]/name-icon:hidden">None</span>
                <span className="hidden @max-[8rem]/name-icon:inline">Icon</span>
              </>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false} className="max-w-[min(20rem,90vw)]">
          <SelectItem value="" label="None">
            None
          </SelectItem>
          {dedupedProjects.map((project) => (
            <SelectItem
              key={project.projectKey}
              value={project.projectKey}
              label={project.displayName}
            >
              <ProjectLabel project={project} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
