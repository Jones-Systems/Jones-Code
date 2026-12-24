import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useThreadShell } from "../../state/entities";

export {
  RequestThreadStatus as PromptThreadStatus,
  RequestThreadTitle as PromptThreadTitle,
} from "../remoteAdmission/RequestThreadStatus";

export function usePromptThreadShell(environmentId: EnvironmentId | null, threadId: string | null) {
  return useThreadShell(
    environmentId && threadId ? scopeThreadRef(environmentId, ThreadId.make(threadId)) : null,
  );
}
