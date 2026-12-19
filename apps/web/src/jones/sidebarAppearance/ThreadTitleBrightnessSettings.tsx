import { T, useGT } from "gt-react";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { sidebarAppearanceScope } from "./model";
import { ThreadTitleBrightnessSlider } from "./ThreadTitleBrightnessSlider";
import { useSidebarAppearanceStore } from "./useSidebarAppearanceStore";
import "./sidebarAppearance.cards.css";

export function ThreadTitleBrightnessSettings() {
  const gt = useGT();
  const store = useSidebarAppearanceStore();
  const original = sidebarAppearanceScope({ ...store.stored, threadTitleBrightnessBoost: 0 });
  const adjusted = sidebarAppearanceScope(store.stored);
  return (
    <SettingsSection title={gt`Thread titles`}>
      <SettingsRow
        title="Sidebar thread title brightness"
        description="Increases sidebar title contrast. Compare the same read thread before and after your adjustment."
        control={
          <div className="w-full @min-[32rem]/settings-row:w-52">
            <ThreadTitleBrightnessSlider
              value={store.stored.threadTitleBrightnessBoost}
              onChange={(threadTitleBrightnessBoost) =>
                store.update({ threadTitleBrightnessBoost })
              }
            />
          </div>
        }
      >
        <div
          className="mt-4 grid gap-3 border-t border-border/60 pt-3 @min-[24rem]/settings-row:grid-cols-2"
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
                className="rounded-lg border border-border/60 bg-sidebar px-3 py-2.5"
              >
                <span
                  data-jones-thread-title="receded"
                  data-jones-thread-title-branch="card"
                  className="text-sm font-normal text-foreground/75"
                >
                  <T>Review release notes</T>
                </span>
              </div>
            </div>
          ))}
        </div>
        <p role="status" className="mt-2 text-xs text-destructive empty:hidden">
          {store.saveFailed ? "Couldn't save; showing the saved appearance." : ""}
        </p>
      </SettingsRow>
    </SettingsSection>
  );
}
