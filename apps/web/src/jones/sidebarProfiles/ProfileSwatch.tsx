import type { SidebarProfileIcon } from "@t3tools/contracts/jones/sidebarProfiles";
import { ProfileGlyph } from "./ProfileGlyph";

export function ProfileSwatch({
  color,
  icon,
}: {
  readonly color: string;
  readonly icon: SidebarProfileIcon | null | undefined;
}) {
  return (
    <span
      aria-hidden
      className="inline-flex size-3.5 shrink-0 items-center justify-center"
      style={{ color }}
    >
      <ProfileGlyph
        icon={icon}
        fallback={<span className="size-2.5 rounded-full bg-current forced-colors:border" />}
      />
    </span>
  );
}
