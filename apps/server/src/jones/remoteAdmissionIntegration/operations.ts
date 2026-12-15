import { isForwardingUploadOperation } from "../mcp/threadAttachmentBundle.ts";
import { isPeerBookkeeping } from "../remoteAdmission/peerBookkeeping.ts";

// Cancellation always remains available. Mutation metadata covers new intake
// surfaces automatically; these observations do not start or change work.
const observations = new Set([
  "task_list",
  "task_status",
  "t3_thread_read",
  "t3_thread_wait",
  "t3_thread_launch_lookup",
]);
const cancellations = new Set([
  "task_cancel",
  "t3_workflow_stop",
  "t3_thread_interrupt",
  "t3_remote_admission_cancel",
  "t3_delegated_launch_cancel",
  "t3_delegated_task_stop",
  "t3_thread_launch_fence",
  "delete_scheduled_task",
]);
export const screensRemoteOperation = (
  operation: string,
  params: Record<string, unknown>,
  readOnly = false,
) =>
  !readOnly &&
  !isPeerBookkeeping(operation) &&
  // The authenticated upload slot only stages bytes. SEND itself still enters review.
  !isForwardingUploadOperation(operation, params) &&
  !observations.has(operation) &&
  !cancellations.has(operation) &&
  !(operation === "t3_queue" && ["list", "read", "cancel"].includes(String(params.action))) &&
  !(operation === "t3_pending_request" && params.action !== "respond") &&
  !(operation === "t3_thread_configure" && params.modelSelection === undefined) &&
  !(operation === "t3_thread_transfer" && params.action === "status") &&
  !(operation === "t3_thread_goal" && ["stop", "pause", "cancel"].includes(String(params.action)));
