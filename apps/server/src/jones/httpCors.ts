import { REMOTE_ADMISSION_POLICY_PATH, VOICE_REVIEW_SETTINGS_PATH } from "@t3tools/contracts";
import { FLEET_UPDATES_HTTP_BASE } from "@t3tools/contracts/jones/fleet-updates";

const putPaths = new Set([
  REMOTE_ADMISSION_POLICY_PATH,
  `${FLEET_UPDATES_HTTP_BASE}/enrollment`,
  `${FLEET_UPDATES_HTTP_BASE}/leader`,
  `${FLEET_UPDATES_HTTP_BASE}/plan-directive`,
  VOICE_REVIEW_SETTINGS_PATH,
]);
const streamSizePath = /^\/api\/device-hub\/vendor\/serve-sim\/helper\/[^/]+\/stream-settings$/;
const webhookPath = /^\/api\/hooks\/[^/]+\/[^/]+$/;

export function browserApiCorsMethodGroup(path: string) {
  if (putPaths.has(path)) return "put";
  // Both groups allow PATCH.
  if (webhookPath.test(path) || streamSizePath.test(path)) return "webhook";
  return "default";
}
