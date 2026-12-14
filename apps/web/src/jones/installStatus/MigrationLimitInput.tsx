import { T } from "gt-react";
import { useId } from "react";
import { Input } from "../../components/ui/input";
import { parseMigrationSeconds } from "./migrationLimit";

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
  const description = useId();
  const invalid = parseMigrationSeconds(value) === undefined;
  return (
    <div className="space-y-1 text-xs">
      <label className="flex flex-wrap items-center justify-between gap-1.5 text-foreground">
        <T>Laptop migration limit (seconds)</T>
        <span className="w-20">
          <Input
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
            aria-describedby={description}
            aria-invalid={invalid}
            onChange={(event) => onChange(event.currentTarget.value)}
          />
        </span>
      </label>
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
        <p>
          <T>
            Allow 1–1800 whole seconds for startup, including migrations. The default is 900.
            Migration estimates at startup are advisory. The limit never increases automatically.
          </T>
        </p>
      </div>
    </div>
  );
}
