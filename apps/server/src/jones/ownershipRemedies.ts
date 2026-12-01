import { BOOT_SERVICE_LAUNCHD_LABEL, BOOT_SERVICE_UNIT_FILE } from "../cloud/bootService.ts";

/**
 * Remedy for a pre-lock upstream background service on a Jones state directory. Upstream's
 * `t3 update`, `npx t3@latest` and `t3 service install` act on upstream T3 Code, not Jones.
 * See docs/user/install.md and docs/operations/persistent-hosts.md.
 */
export const olderBootServiceMessage = (baseDir: string): string =>
  `An upstream T3 Code background service (\`${BOOT_SERVICE_UNIT_FILE}\` on Linux, \`${BOOT_SERVICE_LAUNCHD_LABEL}\` on macOS) set up for ${baseDir} may still run a release without the ownership lock. On that machine, stop and disable that service with its service manager. The Jones CLI's \`t3 service\` commands manage the Jones unit, not this one, and \`t3 update\` and \`npx t3@latest\` act on upstream T3 Code, so do not use them. To run Jones Code in the background, use \`t3 jones host setup\` after stopping the old service (docs/operations/persistent-hosts.md). Then retry. No server was stopped.`;
