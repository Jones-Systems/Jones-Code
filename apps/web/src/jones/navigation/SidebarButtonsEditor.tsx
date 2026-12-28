import {
  SIDEBAR_BUTTON_PLACES,
  type SidebarButtonLayout,
  type SidebarButtonPlace,
} from "@t3tools/contracts/jones/sidebarButtons";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { placeSidebarButton, shiftSidebarButton, SIDEBAR_BUTTONS } from "./navigationEntries";

const PLACE_LABELS = {
  bar: msg("In the bar"),
  more: msg("More menu"),
  hidden: msg("Hidden"),
} as const satisfies Record<SidebarButtonPlace, string>;

export function SidebarButtonsEditor({
  layout,
  onChange,
}: {
  readonly layout: SidebarButtonLayout;
  readonly onChange: (layout: SidebarButtonLayout) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="mt-3 flex flex-col gap-3">
      {SIDEBAR_BUTTON_PLACES.map((place) => (
        <section key={place} aria-label={m(PLACE_LABELS[place])}>
          <h4 className="text-xs font-medium text-muted-foreground">{m(PLACE_LABELS[place])}</h4>
          {layout[place].length === 0 ? (
            <p className="py-1.5 text-xs text-muted-foreground/70">
              <T>Nothing here</T>
            </p>
          ) : (
            <ul>
              {layout[place].map((id, index) => {
                const { icon: Icon, label: rawLabel } = SIDEBAR_BUTTONS[id];
                const label = m(rawLabel);
                return (
                  <li key={id} className="flex items-center gap-1 py-0.5">
                    <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="ms-1 min-w-0 flex-1 truncate text-sm">{label}</span>
                    {place === "hidden" ? null : (
                      <>
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt`Move ${{ button: label }} earlier`}
                          disabled={index === 0}
                          onClick={() => onChange(shiftSidebarButton(layout, place, index, -1))}
                        >
                          <ChevronUpIcon />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt`Move ${{ button: label }} later`}
                          disabled={index === layout[place].length - 1}
                          onClick={() => onChange(shiftSidebarButton(layout, place, index, 1))}
                        >
                          <ChevronDownIcon />
                        </Button>
                      </>
                    )}
                    <Select
                      value={place}
                      onValueChange={(next) => {
                        if (next !== null && next !== place)
                          onChange(placeSidebarButton(layout, id, next));
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-40"
                        aria-label={gt`Where to show ${{ button: label }}`}
                      >
                        <SelectValue>{m(PLACE_LABELS[place])}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        {SIDEBAR_BUTTON_PLACES.map((option) => (
                          <SelectItem key={option} value={option}>
                            {m(PLACE_LABELS[option])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
