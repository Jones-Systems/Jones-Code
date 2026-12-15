import { T } from "gt-react";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import { sidebarAppearanceScope } from "./model";
import { ThreadTitleBrightnessSlider } from "./ThreadTitleBrightnessSlider";
import { useSidebarAppearanceStore } from "./useSidebarAppearanceStore";
import "./sidebarAppearance.cards.css";

/** The sidebar thread title brightness row, with a before-and-after preview of a read thread. */
export function ThreadTitleBrightnessSettingRow() {
  const searchableSetting = useSearchableSetting();
  const store = useSidebarAppearanceStore();
  const original = sidebarAppearanceScope({ ...store.stored, threadTitleBrightnessBoost: 0 });
  const adjusted = sidebarAppearanceScope(store.stored);
  return (
    <SettingsRow
      {...searchableSetting("sidebar-thread-title-brightness")}
      description="Increases sidebar title contrast. Compare the same read thread before and after your adjustment."
      status={
        <span role="status" className="text-destructive">
          {store.saveFailed ? "Couldn't save; showing the saved appearance." : ""}
        </span>
      }
      control={
        <ThreadTitleBrightnessSlider
          variant="settings"
          value={store.stored.threadTitleBrightnessBoost}
          onChange={(threadTitleBrightnessBoost) => store.update({ threadTitleBrightnessBoost })}
        />
      }
    >
      <div
        className="mt-3 mb-2 grid max-w-md grid-cols-2 gap-2"
        role="group"
        aria-label="Thread title previews"
      >
        {(
          [
            ["Original", original],
            ["Adjusted", adjusted],
          ] as const
        ).map(([label, scope]) => (
          <div key={label} {...scope.attributes} style={scope.variables}>
            <p className="mb-1 text-xs text-muted-foreground">{label}</p>
            <div
              data-jones-sidebar-card
              className="rounded-md bg-sidebar px-2.5 py-2 ring-1 ring-border/50"
            >
              <span
                data-jones-thread-title="receded"
                data-jones-thread-title-branch="card"
                className="text-sm font-normal text-foreground/75"
              >
                <T>Read thread</T>
              </span>
            </div>
          </div>
        ))}
      </div>
    </SettingsRow>
  );
}
