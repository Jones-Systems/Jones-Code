import {
  DEFAULT_UNATTENDED_UPDATES,
  type UnattendedUpdatesSettings,
} from "@t3tools/contracts/jones/unattendedUpdates";

export const unattendedUpdatesChanged = (saved: UnattendedUpdatesSettings): boolean =>
  saved.enabled !== DEFAULT_UNATTENDED_UPDATES.enabled ||
  saved.windowStart !== DEFAULT_UNATTENDED_UPDATES.windowStart ||
  saved.windowEnd !== DEFAULT_UNATTENDED_UPDATES.windowEnd ||
  saved.timeZone !== DEFAULT_UNATTENDED_UPDATES.timeZone;
