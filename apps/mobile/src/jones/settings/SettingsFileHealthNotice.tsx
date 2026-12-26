import {
  pullRequestWatchIssueOf,
  settingsFileIssuesOf,
} from "@t3tools/client-runtime/jones/settings-file-issues";
import { T, Var } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import type { SettingsTarget } from "../../features/settings/settings-environment-filter";

/**
 * Says which selected environments have a settings.json they cannot use. The issue belongs to the
 * environment that reported it: with several selected, one broken file names its own machine and
 * says nothing about the others. An environment that reports it usable again drops out. One that
 * stopped watching pull requests is named the same way, in the server's words.
 */
export function SettingsFileHealthNotice(props: { readonly targets: readonly SettingsTarget[] }) {
  const affected = props.targets.flatMap((target) => {
    const issues = settingsFileIssuesOf(target.serverConfig.issues);
    return issues.length === 0 ? [] : [{ target, issues }];
  });
  const unwatched = props.targets.flatMap((target) => {
    const issue = pullRequestWatchIssueOf(target.serverConfig.issues);
    return issue === undefined ? [] : [{ target, issue }];
  });
  if (affected.length === 0 && unwatched.length === 0) return null;
  return (
    <View className="gap-3">
      {affected.map(({ target, issues }) => (
        <View key={target.environmentId} className="gap-1 px-2 android:px-4">
          <Text className="text-sm font-medium text-foreground">
            <T>
              The settings file on <Var>{target.label}</Var> cannot be used
            </T>
          </Text>
          {issues.map((issue) => (
            <Text key={`${issue.kind}:${issue.message}`} className="text-sm text-foreground-muted">
              {issue.message}
            </Text>
          ))}
          <Text className="text-sm text-foreground-muted">
            <T>Settings changes are not saved until the file is fixed.</T>
          </Text>
        </View>
      ))}
      {unwatched.map(({ target, issue }) => (
        <View key={`watch:${target.environmentId}`} className="gap-1 px-2 android:px-4">
          <Text className="text-sm font-medium text-foreground">{target.label}</Text>
          <Text className="text-sm text-foreground-muted">{issue.message}</Text>
        </View>
      ))}
    </View>
  );
}
