import { useGT } from "gt-react";
import { ImageIcon, ImageOffIcon, ImagePlusIcon } from "lucide-react";
import { useId, type RefObject } from "react";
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
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../../components/ui/select";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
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
  const gt = useGT();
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
                <MenuSubTrigger aria-label={gt`More projects`}>
                  <span>{gt`More projects…`}</span>
                </MenuSubTrigger>
                <MenuSubPopup className="max-w-[min(20rem,var(--available-width))]">
                  {overflow.map((project) => (
                    <MenuRadioItem key={project.projectKey} value={project.projectKey} closeOnClick>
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

/** The square button before the name in the "New Workstream" form. Its parent sets its size. */
export function WorkstreamNameIconPicker({
  projects,
  value,
  onChange,
  disabled,
  rowRef,
}: {
  projects: readonly WorkstreamNameIconProject[];
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
  /** The form row the list lines up with and never grows wider than. */
  rowRef: RefObject<HTMLElement | null>;
}) {
  const gt = useGT();
  const valueId = useId();
  const dedupedProjects = dedupeWorkstreamNameIconProjects(projects, value);
  const selection = dedupedProjects.find(({ projectKey }) => projectKey === value);
  const current = selection?.displayName ?? (value ? gt`Unavailable project` : gt`None`);
  return (
    <Select value={value ?? ""} onValueChange={(key) => onChange(key || null)} disabled={disabled}>
      <Tooltip>
        <TooltipTrigger
          render={
            <SelectTrigger
              aria-label={gt`Icon`}
              aria-describedby={valueId}
              size="compact"
              valueSizing
              icon={
                <span className="grid">
                  {selection ? (
                    <ProjectFavicon project={selection} className="size-3.5" />
                  ) : value ? (
                    <ImageOffIcon aria-hidden />
                  ) : (
                    <ImagePlusIcon aria-hidden />
                  )}
                </span>
              }
            />
          }
        >
          <span id={valueId} className="sr-only">
            {current}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="bottom">
          {value ? gt`Icon: ${{ name: current }}` : gt`Add an icon`}
        </TooltipPopup>
      </Tooltip>
      <SelectPopup
        align="start"
        alignItemWithTrigger={false}
        anchor={rowRef}
        // The class lands inside the popup's 1px borders.
        className="max-w-[min(20rem,var(--anchor-width)_-_2px)]"
      >
        <SelectItem value="" label={gt`None`}>
          {gt`None`}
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
  );
}
