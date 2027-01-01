// The registry of PR visual scenes. Scene ids are the contract with the exporter's
// JONES_PR_VISUALS_SCENARIOS and with the frames it pairs, so they are stable names: add a scene
// here, never rename one.
import type { VisualScene } from "../kit/sdk";
import { chatThreadLinks } from "./chatThreadLinks";
import { commandPalette } from "./commandPalette";
import { composerWorkstreamPicker } from "./composerWorkstreamPicker";
import { dispatcherMains } from "./dispatcherMains";
import { installChange } from "./installChange";
import { linkedRequests } from "./linkedRequests";
import { pullRequestVersion } from "./pullRequestVersion";
import { rightPanelAndDiff } from "./rightPanelAndDiff";
import { settingsAppearance } from "./settingsAppearance";
import { settingsStorage } from "./settingsStorage";
import { sidebarAllWorkstreams } from "./sidebarAllWorkstreams";
import { sidebarProfileIcons } from "./sidebarProfileIcons";
import { sidebarWorkspace } from "./sidebarWorkspace";
import { threadDetailsSideChat } from "./threadDetailsSideChat";
import { workstreamCreate } from "./workstreamCreate";

export const SCENE_IDS = [
  "threadDetailsSideChat",
  "chatThreadLinks",
  "sidebarWorkspace",
  "rightPanelAndDiff",
  "commandPalette",
  "settingsAppearance",
  "settingsStorage",
  "workstreamCreate",
  "linkedRequests",
  "dispatcherMains",
  "sidebarAllWorkstreams",
  "sidebarProfileIcons",
  "composerWorkstreamPicker",
  "installChange",
  "pullRequestVersion",
] as const;

export type SceneId = (typeof SCENE_IDS)[number];

export const SCENES = {
  threadDetailsSideChat,
  chatThreadLinks,
  sidebarWorkspace,
  rightPanelAndDiff,
  commandPalette,
  settingsAppearance,
  settingsStorage,
  workstreamCreate,
  linkedRequests,
  dispatcherMains,
  sidebarAllWorkstreams,
  sidebarProfileIcons,
  composerWorkstreamPicker,
  installChange,
  pullRequestVersion,
} satisfies Record<SceneId, VisualScene>;

export function isSceneId(value: string): value is SceneId {
  return (SCENE_IDS as ReadonlyArray<string>).includes(value);
}
