import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { T, useGT, Var } from "gt-react";

import { SettingsRow } from "~/components/settings/settingsLayout";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { serverEnvironment } from "~/state/server";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import { describeOldDatabaseCopies } from "./oldDatabaseCopiesText";

const installCopiesAtom = environmentAtomList("web-install-copies", (environmentId) =>
  serverEnvironment.installCopies({ environmentId, input: {} }),
);

/**
 * What the last cleanup check found on each selected machine. It reports only; the Install
 * retention setting above stays the one place that approves a removal.
 */
export function OldDatabaseCopies({
  environments,
}: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly serverConfig: Pick<ServerConfig, "environment" | "settings"> | null;
  }>;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const supported = environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.installCopies === true,
  );
  const results = useAtomValue(
    installCopiesAtom(environmentIdsKey(supported.map(({ environmentId }) => environmentId))),
  );
  return supported.map(({ environmentId, label, serverConfig }, index) => {
    const result = results[index];
    // Machines without a desktop install, such as a server, have no saved copies to report.
    if (result?._tag !== "Success" || result.value === null) return null;
    const { stuck, lines, detail } = describeOldDatabaseCopies(
      result.value,
      serverConfig?.settings.storageCleanup.installRetention === "retire",
      gt,
    );
    const checkedAt = formatDateTimeTimestamp(result.value.checkedAt, timestampFormat);
    return (
      <SettingsRow
        key={environmentId}
        title={
          environments.length > 1
            ? gt`Old database copies on ${{ environment: label }}`
            : gt`Old database copies`
        }
        description={lines.map((line, position) => (
          <span
            key={line}
            className={cn("block", stuck && position === 0 && "text-warning-foreground")}
          >
            {line}
          </span>
        ))}
        status={
          <>
            {checkedAt !== "" && (
              <span className="block">
                <T>
                  Last checked <Var>{checkedAt}</Var>
                </T>
              </span>
            )}
            {detail !== undefined && (
              <span className="block break-words select-text">
                <T>
                  Detail: <Var>{detail}</Var>
                </T>
              </span>
            )}
          </>
        }
      />
    );
  });
}
