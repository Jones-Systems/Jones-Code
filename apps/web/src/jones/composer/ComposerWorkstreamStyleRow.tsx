import { useGT } from "gt-react";
import { SettingResetButton, SettingsRow } from "../../components/settings/settingsLayout";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import {
  DEFAULT_COMPOSER_WORKSTREAM_STYLE,
  resetComposerWorkstreamStyle,
  setComposerWorkstreamStyle,
  useComposerWorkstreamStyle,
} from "./composerWorkstreamStyle";

export function ComposerWorkstreamStyleRow() {
  const gt = useGT();
  const style = useComposerWorkstreamStyle();
  const label = gt`Composer Workstream style`;
  const pillLabel = gt`Pill (default)`;
  const plainLabel = gt`Plain`;

  return (
    <SettingsRow
      title={label}
      devicePreference
      description={gt`Show the main-thread Workstream control next to Attach as a pill or plain inline button.`}
      resetAction={
        style !== DEFAULT_COMPOSER_WORKSTREAM_STYLE ? (
          <SettingResetButton
            ariaLabel={gt`Reset Composer Workstream style to default`}
            onClick={resetComposerWorkstreamStyle}
          />
        ) : null
      }
      control={
        <div className="w-full sm:w-40">
          <Select
            value={style}
            onValueChange={(value) => {
              if (value === "pill" || value === "subtle") setComposerWorkstreamStyle(value);
            }}
          >
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={label}>
              <SelectValue>{style === "pill" ? pillLabel : plainLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="pill">{pillLabel}</SelectItem>
              <SelectItem value="subtle">{plainLabel}</SelectItem>
            </SelectPopup>
          </Select>
        </div>
      }
    />
  );
}
