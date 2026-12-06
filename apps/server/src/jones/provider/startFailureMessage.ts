import { startFailureDiagnosticCode } from "./startFailureDiagnostics.ts";

// Some Effect tagged errors have blank messages. Use a reviewed diagnostic
// for runtime refusals and retain the authored start error for other causes.
export function startFailureCauseMessage(error: Error, nestedCause: unknown): string {
  if (nestedCause instanceof Error && nestedCause.message.trim() !== "") {
    return nestedCause.message;
  }
  if (typeof nestedCause === "string" && nestedCause.trim() !== "") return nestedCause;
  const reason = startFailureDiagnosticCode(nestedCause);
  switch (reason) {
    case undefined:
      return error.message;
    case "runtime_use_workspace_alias":
      return "The provider cannot open the workspace through a symbolic link.";
    case "runtime_use_conflicting_deletion":
      return "Workspace deletion is in progress or still unresolved.";
    case "runtime_use_unavailable":
      return "The provider could not verify that the workspace is safe to use.";
    default:
      return `A runtime safety check blocked provider startup (${reason}).`;
  }
}
