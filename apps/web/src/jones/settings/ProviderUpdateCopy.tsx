import { T } from "gt-react";

/** Jones takes its model catalog from the installed build, never a download (docs/user/updating.md). */
export function ProviderUpdateChecksDescription() {
  return (
    <T>
      Check installed provider CLIs for newer available versions. Model catalogs come with the
      installed build, so this does not download model catalog updates.
    </T>
  );
}

export function ProviderHealthIntervalDescription() {
  return (
    <T>
      Refresh provider availability, versions, and auth state. Model catalogs come with the
      installed build.
    </T>
  );
}
