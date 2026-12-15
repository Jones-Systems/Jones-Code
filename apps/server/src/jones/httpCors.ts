import {
  PREVIEW_COMPANION_HTTP_BASE,
  REMOTE_ADMISSION_POLICY_PATH,
  VOICE_REVIEW_SETTINGS_PATH,
} from "@t3tools/contracts";
import { FLEET_UPDATES_HTTP_BASE } from "@t3tools/contracts/jones/fleet-updates";

const putPaths = new Set([
  REMOTE_ADMISSION_POLICY_PATH,
  `${FLEET_UPDATES_HTTP_BASE}/enrollment`,
  `${FLEET_UPDATES_HTTP_BASE}/leader`,
  `${FLEET_UPDATES_HTTP_BASE}/plan-directive`,
  `${PREVIEW_COMPANION_HTTP_BASE}/default`,
  VOICE_REVIEW_SETTINGS_PATH,
]);
const previewCompanionThreadPath = new RegExp(`^${PREVIEW_COMPANION_HTTP_BASE}/threads/[^/]+$`);
const webhookPath = /^\/api\/hooks\/[^/]+\/[^/]+$/;

export function browserApiCorsMethodGroup(path: string) {
  if (putPaths.has(path) || previewCompanionThreadPath.test(path)) return "put";
  if (webhookPath.test(path)) return "webhook";
  return "default";
}
