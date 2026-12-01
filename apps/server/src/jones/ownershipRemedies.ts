import { BOOT_SERVICE_LAUNCHD_LABEL, BOOT_SERVICE_UNIT_FILE } from "../cloud/bootService.ts";

/**
 * Remedy for a pre-lock `t3code.service` unit on a Jones state directory. The check matches
 * by unit name only, so it can be upstream's service or a Jones host adopted under that
 * legacy name; stopping it blindly could take down a live host. `t3 update`, `npx t3@latest`
 * and `t3 service install` act on upstream T3 Code. See docs/operations/persistent-hosts.md.
 */
export const olderBootServiceMessage = (baseDir: string): string =>
  `A \`${BOOT_SERVICE_UNIT_FILE}\` unit (\`${BOOT_SERVICE_LAUNCHD_LABEL}\` on macOS) set up for ${baseDir} may still run a release without the ownership lock. It can be an upstream T3 Code service or a Jones host adopted under that legacy name. On that machine, first run \`t3 jones host status --base-dir ${baseDir}\`. If it reports a Jones host, or an update restart is pending, wait for the restart instead of stopping it. Stop and disable only a confirmed upstream unit, with its service manager. The Jones CLI's \`t3 service\` commands manage the Jones unit, not an upstream one, and \`t3 update\` and \`npx t3@latest\` act on upstream T3 Code, so do not use them. To run Jones Code in the background, use \`t3 jones host setup\` (docs/operations/persistent-hosts.md). Then retry. No server was stopped.`;
