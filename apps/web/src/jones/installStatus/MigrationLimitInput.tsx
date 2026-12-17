import { InfoIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useId } from "react";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { parseMigrationSeconds } from "./migrationLimit";

/**
 * Laptop's numeric migration limit. The explanation sits behind an "i" button that opens on
 * hover, click, tap and keyboard activation; only an active error or CLI note shows inline.
 */
export function MigrationLimitInput({
  value,
  disabled,
  onChange,
  fromCli,
}: {
  readonly value: string;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
  readonly fromCli: boolean;
}) {
  const gt = useGT();
  const input = useId();
  const description = useId();
  const invalid = parseMigrationSeconds(value) === undefined;
  const described = invalid || fromCli;
  return (
    <div className="space-y-1 text-xs" data-migration-limit="">
      <div className="flex min-w-0 items-center gap-1 text-foreground">
        <label htmlFor={input} className="min-w-0">
          <T>Laptop migration limit (seconds)</T>
        </label>
        <Popover>
          <PopoverTrigger
            openOnHover
            delay={250}
            aria-label={gt`About the Laptop migration limit`}
            data-migration-limit-info=""
            render={<Button size="icon-micro" variant="ghost-muted" className="shrink-0" />}
          >
            <InfoIcon aria-hidden />
          </PopoverTrigger>
          <PopoverPopup side="top" align="start" width="sm" padding="compact">
            <p className="text-xs" data-migration-limit-explanation="">
              <T>
                Allow 1–1800 whole seconds for startup, including migrations. The default is 900.
                Migration estimates at startup are advisory. The limit never increases
                automatically.
              </T>
            </p>
          </PopoverPopup>
        </Popover>
        <span className="ml-auto w-20 shrink-0">
          <Input
            id={input}
            nativeInput
            size="compact"
            type="number"
            min={1}
            max={1800}
            step={1}
            required
            inputMode="numeric"
            value={value}
            disabled={disabled}
            aria-describedby={described ? description : undefined}
            aria-invalid={invalid}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
        </span>
      </div>
      {described ? (
        <div id={description} className="text-muted-foreground">
          {invalid ? (
            <p role="alert" className="text-destructive">
              <T>Enter a whole number from 1 to 1800.</T>
            </p>
          ) : null}
          {fromCli ? (
            <p>
              <T>Set from the CLI for this build.</T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
