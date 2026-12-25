import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { buildHomeProjectScopes } from "../../features/home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
} from "../../features/threads/new-task-project-selection";
import { useNewTaskProjectDefaults } from "../../features/threads/use-new-task-project-defaults";
import {
  buildModelOptions,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
} from "../../lib/modelOptions";
import { useNowMinuteMs } from "../../lib/clock";
import { useProjects } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { useStickyComposerModelSelection } from "../../state/use-composer-drafts";

export type NewDispatcherSettings = {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
};

export type CreateDispatcher = (
  project: EnvironmentProject,
  settings: NewDispatcherSettings,
  /** The host has a Dispatcher default model; the phone's own default must not replace it. */
  hostChoosesModel: boolean,
) => void;

export function NewDispatcherProjectPicker(props: {
  readonly permitted: ReadonlySet<EnvironmentId>;
  readonly preferredEnvironment: EnvironmentId | null;
  readonly saving: boolean;
  readonly manual?: boolean;
  readonly onCreate: CreateDispatcher;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { colors } = useControlTheme();
  const projects = useProjects();
  const grouping = useMobileProjectGroupingSettings();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<EnvironmentProject | null>(null);
  const project =
    selected && props.permitted.has(selected.environmentId)
      ? (projects.find(
          (item) => item.id === selected.id && item.environmentId === selected.environmentId,
        ) ?? null)
      : null;
  const defaults = useNewTaskProjectDefaults(project);
  const sticky = useStickyComposerModelSelection();
  const config = defaults.serverConfig;
  const projectId = project?.id ?? null;
  const projectDefaultSelection = resolveDefaultableModelSelection(
    config,
    defaults.projectSettings.settings.defaultModelSelection,
    projectId,
  );
  const stickySelection = resolveDefaultableModelSelection(config, sticky, projectId);
  const defaultSelection = resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection,
    stickySelection,
    modelOptions: buildModelOptions(
      config,
      projectDefaultSelection ?? stickySelection,
      undefined,
      projectId,
    ),
  });
  const now = useNowMinuteMs();
  const { selection } = resolveNewThreadModelSelection({
    defaultSelection,
    explicitSelection: projectDefaultSelection ? null : stickySelection,
    fallbackSelection: config?.settings.fallbackModelSelection ?? null,
    providers: config?.providers ?? [],
    settings: config?.settings,
    projectId,
    now,
  });
  const groups = filterProjectScopes(
    pickableProjectGroups(
      buildHomeProjectScopes(
        {
          projects: projects.filter(({ environmentId }) => props.permitted.has(environmentId)),
          environmentId: null,
          projectGroupingMode: grouping.sidebarProjectGroupingMode,
        },
        messages,
      ),
    ),
    query,
  );

  return (
    <View className="flex-1 gap-3 px-4">
      <TextInput
        accessibilityLabel={gt`Search projects`}
        placeholder={gt`Search projects`}
        placeholderTextColor={colors["--color-foreground-muted"]}
        value={query}
        onChangeText={setQuery}
        className="min-h-[44px] rounded-xl bg-grouped-card px-3 text-foreground"
      />
      <ScreenScrollView className="flex-1" keyboardShouldPersistTaps="handled">
        {groups.map((group) => {
          const candidate = getProjectScopeSelectionTarget(
            group,
            props.preferredEnvironment,
            props.permitted,
          );
          return (
            <Pressable
              key={group.key}
              accessibilityRole="button"
              accessibilityState={{ selected: candidate === project }}
              className="min-h-[44px] justify-center border-b border-divider px-3 py-2"
              disabled={props.saving}
              onPress={() => setSelected(candidate)}
            >
              <Text className="text-foreground">{group.title}</Text>
              <Text className="text-sm text-foreground-muted">{candidate.workspaceRoot}</Text>
            </Pressable>
          );
        })}
        {groups.length === 0 ? (
          <Text className="text-foreground-muted">{gt`No available projects.`}</Text>
        ) : null}
      </ScreenScrollView>
      {project && (!config || !selection) ? (
        <Text className="text-sm text-foreground-muted">
          {props.manual
            ? gt`A model must be available before creating a thread.`
            : gt`A model must be available before creating a dispatcher.`}
        </Text>
      ) : null}
      <Button
        label={props.manual ? gt`Create thread` : gt`Create dispatcher`}
        disabled={props.saving || !project || !config || !selection}
        onPress={() => {
          if (project && config && selection)
            props.onCreate(
              project,
              {
                modelSelection: selection,
                runtimeMode: defaults.projectSettings.settings.defaultRuntimeMode,
              },
              config.settings.dispatcherDefaultModelSelection !== null,
            );
        }}
      />
    </View>
  );
}
