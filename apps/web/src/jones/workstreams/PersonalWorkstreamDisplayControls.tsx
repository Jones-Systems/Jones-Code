import { Menu } from "@base-ui/react/menu";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { MenuGroup, MenuGroupLabel } from "../../components/ui/menu";
import {
  PERSONAL_THREAD_LIMITS,
  isPersonalThreadLimit,
  type PersonalThreadLimit,
} from "./personalThreadWindow";

export function PersonalWorkstreamVisibleThreads({
  limit,
  onChange,
}: {
  limit: PersonalThreadLimit;
  onChange: (limit: PersonalThreadLimit) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (value: string) => {
    const count = /^[0-9]+$/.test(value) ? Number(value) : NaN;
    if (isPersonalThreadLimit(count)) onChange(count);
    setDraft(null);
  };

  return (
    <MenuGroup className="flex items-center justify-between">
      <MenuGroupLabel>
        <T>Visible threads</T>
      </MenuGroupLabel>
      <div className="mr-2 flex items-center gap-1">
        <input
          type="text"
          inputMode="numeric"
          tabIndex={-1}
          aria-label={gt("Visible threads count")}
          className="h-6 w-9 rounded-md border border-border bg-input/50 px-1 text-center text-xs tabular-nums outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          value={draft ?? String(limit)}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={(event) => commit(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") return;
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              commit(event.currentTarget.value);
            }
          }}
          onKeyUp={(event) => {
            if (event.key !== "Escape") event.stopPropagation();
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        />
        <Menu.RadioGroup
          value={String(limit)}
          className="flex items-center gap-0.5"
          aria-label={gt("Default visible threads")}
        >
          {PERSONAL_THREAD_LIMITS.map((value, index) => (
            <span key={value} className="contents">
              {index > 0 ? (
                <span aria-hidden className="text-muted-foreground/60">
                  ·
                </span>
              ) : null}
              <Menu.RadioItem
                value={String(value)}
                closeOnClick={false}
                className="flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-md px-1.5 text-xs text-muted-foreground outline-none hover:text-foreground data-checked:bg-input/72 data-checked:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  setDraft(null);
                  onChange(value);
                }}
              >
                {value}
              </Menu.RadioItem>
            </span>
          ))}
        </Menu.RadioGroup>
      </div>
    </MenuGroup>
  );
}
