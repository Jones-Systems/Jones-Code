import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  HostStartAdmissionConfigError,
  HostStartAdmissionModeUpdateInput,
  HostStartAdmissionReadInput,
  HostStartAdmissionSnapshot,
} from "./hostStartAdmission.ts";

export const HOST_START_ADMISSION_RPC_METHODS = {
  serverGetHostStartAdmission: "server.getHostStartAdmission",
  serverSetHostStartAdmissionMode: "server.setHostStartAdmissionMode",
} as const;

export const GetHostStartAdmissionRpc = Rpc.make(
  HOST_START_ADMISSION_RPC_METHODS.serverGetHostStartAdmission,
  {
    payload: HostStartAdmissionReadInput,
    success: Schema.NullOr(HostStartAdmissionSnapshot),
    error: EnvironmentAuthorizationError,
  },
);

export const SetHostStartAdmissionModeRpc = Rpc.make(
  HOST_START_ADMISSION_RPC_METHODS.serverSetHostStartAdmissionMode,
  {
    payload: HostStartAdmissionModeUpdateInput,
    success: HostStartAdmissionSnapshot,
    error: Schema.Union([HostStartAdmissionConfigError, EnvironmentAuthorizationError]),
  },
);
