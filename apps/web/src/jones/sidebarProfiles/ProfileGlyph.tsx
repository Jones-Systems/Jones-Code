import type { SidebarProfileIcon } from "@t3tools/contracts/jones/sidebarProfiles";
import { lazy, Suspense, type ReactNode } from "react";

const LucideProfileGlyph = lazy(() =>
  import("../../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: ({ name, fallback }: { readonly name: string; readonly fallback: ReactNode }) => {
      const Icon = lucideIconByName(name);
      return Icon ? <Icon aria-hidden className="size-3.5 shrink-0" /> : fallback;
    },
  })),
);

export function ProfileGlyph({
  icon,
  fallback,
}: {
  readonly icon: SidebarProfileIcon | null | undefined;
  readonly fallback: ReactNode;
}) {
  if (icon?.kind === "lucide") {
    return (
      <Suspense fallback={fallback}>
        <LucideProfileGlyph name={icon.name} fallback={fallback} />
      </Suspense>
    );
  }
  if (icon?.kind === "emoji") {
    return (
      <span
        aria-hidden
        className="inline-flex size-3.5 items-center justify-center text-sm leading-none"
      >
        {icon.emoji}
      </span>
    );
  }
  return fallback;
}
