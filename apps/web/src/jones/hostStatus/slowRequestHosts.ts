import type { EnvironmentRpcRequestObservation } from "@t3tools/client-runtime/rpc";
import { getActiveLocale } from "../../i18n/messages";
import { installDeviceNames } from "../installStatus/deviceNames";

export function slowRequestHosts(
  requests: ReadonlyArray<EnvironmentRpcRequestObservation>,
): string {
  const hosts = new Map(
    requests.map(({ environmentId, environmentLabel }) => [environmentId, environmentLabel]),
  );
  const names = installDeviceNames(Array.from(hosts, ([key, label]) => ({ key, label })));
  return new Intl.ListFormat(getActiveLocale()).format(
    Array.from(names.values(), (name) => name.short),
  );
}
