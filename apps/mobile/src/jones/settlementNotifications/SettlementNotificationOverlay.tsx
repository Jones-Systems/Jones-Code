import { settlementRemainingRows } from "@t3tools/client-runtime/jones/settlement-notifications";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  personalThreadKey,
  type PersonalWorkstreamView,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useLinkTo } from "@react-navigation/native";
import type {
  SettlementEntry,
  SettlementOriginResolver,
} from "@t3tools/client-runtime/jones/settlement-notifications";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { part, plural, useGT } from "gt-react-native";
import { LegendList } from "@legendapp/list/react-native";
import { Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText } from "../../components/ui/AppText";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { IconButton } from "../../components/ui/IconButton";
import { environmentCatalog } from "../../connection/catalog";
import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { usePersonalMobileBinding } from "../../features/workstreams/usePersonalMobileBinding";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { APP_BAR_HEIGHT } from "../../lib/layoutMetrics";
import { normalizeNativeMarkdownUrl } from "../../lib/markdownLinks";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { MOBILE_TYPOGRAPHY } from "../../lib/typography";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveThreadLink, useProject, useThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { environmentShell } from "../../state/shell";
import { threadFamilies } from "../../state/threads";
import { settlementNotificationController as controller } from "./controller";
import { resolveSettlementOrigins } from "./resolveOrigins";
import { encodeThreadDeepLink } from "./navigation";

function EnvironmentObserver(props: {
  readonly environmentId: EnvironmentId;
  readonly entries: readonly SettlementEntry[];
}) {
  const state = useAtomValue(environmentShell.stateValueAtom(props.environmentId));
  const familyEvidenceAtom = useMemo(
    () =>
      Atom.make((get) => {
        const shell = get(environmentShell.stateValueAtom(props.environmentId));
        if (shell.status !== "live") return [];
        return props.entries
          .filter((entry) => entry.environmentId === props.environmentId)
          .flatMap((entry) => {
            const result = get(threadFamilies.familyAtom(props.environmentId, entry.threadId));
            return AsyncResult.isSuccess(result) && !result.waiting
              ? [{ threadId: entry.threadId, generation: shell.generation, family: result.value }]
              : [];
          });
      }),
    [props.environmentId, props.entries],
  );
  const families = useAtomValue(familyEvidenceAtom);
  const resolveOrigins = useMemo<SettlementOriginResolver>(
    () => (arrivals) => resolveSettlementOrigins(props.environmentId, arrivals),
    [props.environmentId],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Feed committed live thread observations and origin evidence to the settlement notification controller.
  useEffect(() => {
    if (state.status === "live")
      controller.observe(props.environmentId, state, { resolveOrigins, families });
  }, [props.environmentId, state, resolveOrigins, families]);
  return null;
}

function SettlementRow({
  entry,
  workstream,
  collapsed,
  onToggle,
  onDismiss,
}: {
  readonly entry: SettlementEntry;
  readonly workstream: PersonalWorkstreamView | undefined;
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly onDismiss: (() => void) | undefined;
}) {
  const gt = useGT();
  const linkTo = useLinkTo();
  const shell = useThreadShell(scopeThreadRef(entry.environmentId, entry.threadId));
  const project = useProject(shell ? scopeProjectRef(entry.environmentId, shell.projectId) : null);
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const textStyle = { ...nativeTextStyle, ...MOBILE_TYPOGRAPHY.footnote };
  const title = entry.title || "Untitled thread";
  const hasNotes = Boolean(entry.projectRemaining?.length);
  const hasDetails = hasNotes || entry.answer !== undefined;

  function openLink(href: string) {
    const link = parseThreadLinkHref(href);
    if (link) {
      const target =
        resolveThreadLink((atom) => appAtomRegistry.get(atom), link, entry.environmentId) ??
        scopeThreadRef(link.environmentId ?? entry.environmentId, link.threadId);
      linkTo(encodeThreadDeepLink(target));
      return;
    }
    void tryOpenWebLink(normalizeNativeMarkdownUrl(href), "markdown-link");
  }

  return (
    <View className="relative rounded-md px-1 pb-1">
      {hasDetails ? (
        <Pressable
          accessible={false}
          importantForAccessibility="no"
          style={StyleSheet.absoluteFill}
          onPress={onToggle}
        />
      ) : null}
      <View pointerEvents="box-none" className="min-h-11 flex-row items-center gap-2">
        <View pointerEvents="none" className="size-4 shrink-0">
          {project ? (
            <ProjectFavicon
              environmentId={project.environmentId}
              workspaceRoot={project.workspaceRoot}
              faviconPath={project.faviconPath}
              projectIcon={project.projectIcon}
              projectTitle={project.title}
              size={16}
            />
          ) : (
            <SymbolView name="folder" size={16} tintColorClassName="accent-icon-muted" />
          )}
        </View>
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={title}
          onPress={() => linkTo(encodeThreadDeepLink(entry))}
          className="min-w-0 shrink py-2"
        >
          <AppText textRole="footnote" className="text-primary underline">
            {title}
          </AppText>
        </Pressable>
        {workstream ? (
          <View pointerEvents="none" className="ml-auto max-w-[36%] flex-row items-center gap-1">
            <View
              className="size-1.5 shrink-0 rounded-full bg-foreground-muted"
              style={workstream.color ? { backgroundColor: workstream.color } : undefined}
            />
            <AppText textRole="caption" className="shrink text-foreground-muted" numberOfLines={1}>
              {workstream.name}
            </AppText>
          </View>
        ) : null}
        {hasDetails ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              entry.answer !== undefined
                ? collapsed
                  ? gt`Show answer from ${{ title }}`
                  : gt`Hide answer from ${{ title }}`
                : collapsed
                  ? gt`Show remaining work for ${{ title }}`
                  : gt`Hide remaining work for ${{ title }}`
            }
            accessibilityState={{ expanded: !collapsed }}
            className={`min-h-11 min-w-11 shrink-0 items-center justify-center ${workstream ? "" : "ml-auto"}`}
            onPress={onToggle}
          >
            <SymbolView
              name={collapsed ? "chevron.down" : "chevron.up"}
              size={16}
              tintColorClassName="accent-icon-muted"
            />
          </Pressable>
        ) : null}
        {onDismiss ? (
          <IconButton
            accessibilityLabel={gt`Dismiss answer from ${{ title }}`}
            icon="xmark"
            onPress={onDismiss}
          />
        ) : null}
      </View>
      {entry.answer !== undefined && !collapsed ? (
        <View pointerEvents="box-none" className="py-1 pl-1">
          <SelectableMarkdownText
            markdown={entry.answer}
            textStyle={textStyle}
            preserveSoftBreaks
            onLinkPress={openLink}
          />
        </View>
      ) : null}
      {hasNotes && !collapsed ? (
        <View pointerEvents="box-none" className="gap-1 py-1">
          {settlementRemainingRows(entry.projectRemaining).map((item) => (
            <View key={item.key} pointerEvents="box-none" className="flex-row gap-1.5 pl-1">
              <AppText aria-hidden textRole="footnote" className="text-foreground-muted">
                •
              </AppText>
              <View className="min-w-0 flex-1">
                <SelectableMarkdownText
                  markdown={item.label}
                  textStyle={textStyle}
                  preserveSoftBreaks
                  onLinkPress={openLink}
                />
              </View>
            </View>
          ))}
        </View>
      ) : null}
      {entry.threadGone ? (
        <AppText textRole="label" className="text-foreground-muted">
          {gt`Thread no longer available`}
        </AppText>
      ) : null}
    </View>
  );
}

function SettlementBanner(props: {
  readonly entries: readonly SettlementEntry[];
  readonly answers: boolean;
  readonly maxListHeight: number;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(new Set());
  const { environments } = useEnvironments();
  const { state } = usePersonalMobileBinding(environments.map((entry) => entry.environmentId));
  const single = props.entries.length === 1 ? props.entries[0] : undefined;
  const shownIds = props.entries.map((entry) => entry.id);
  const count = props.entries.length;
  const title = props.answers
    ? single
      ? gt`Thread answer`
      : gt`${plural({ count }, { one: part`${{ count }} thread answer`, other: part`${{ count }} thread answers` })}`
    : single
      ? "Thread settled"
      : `${count} threads settled`;

  function toggle(id: string) {
    setCollapsedIds((previous) => {
      const next = new Set(shownIds.filter((shown) => previous.has(shown)));
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <GlassSurface className="p-3" style={{ borderRadius: MOBILE_SHAPE.toast }}>
      <View className="flex-row items-center gap-3">
        <SymbolView
          name={props.answers ? "text.bubble" : "checkmark.circle"}
          size={20}
          tintColorClassName="accent-icon"
        />
        <View className="min-w-0 flex-1" accessibilityLiveRegion="polite">
          {single ? (
            <AppText textRole="footnote" className="font-t3-semibold">
              {title}
            </AppText>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={title}
              accessibilityState={{ expanded }}
              onPress={() => setExpanded((value) => !value)}
              className="min-h-11 flex-row items-center justify-between gap-2"
            >
              <AppText textRole="footnote" className="font-t3-semibold flex-1">
                {title}
              </AppText>
              <SymbolView
                name={expanded ? "chevron.up" : "chevron.down"}
                size={16}
                tintColorClassName="accent-icon"
              />
            </Pressable>
          )}
        </View>
        <IconButton
          accessibilityLabel={
            !props.answers
              ? gt`Dismiss settlement notification`
              : single
                ? gt`Dismiss answer`
                : gt`Dismiss all answers`
          }
          icon="xmark"
          onPress={() => controller.dismiss(shownIds)}
        />
      </View>
      {single || expanded ? (
        // oxlint-disable-next-line t3code/require-registered-list-scroll -- The notification overlay sits above navigation and scrolls independently of the screen header.
        <LegendList
          data={props.entries}
          keyExtractor={(entry) => entry.id}
          renderItem={({ item }) => {
            const workstreamId = state.assignmentsByThreadKey.get(
              personalThreadKey({ environmentId: item.environmentId, id: item.threadId }),
            )?.workstreamId;
            return (
              <SettlementRow
                entry={item}
                workstream={state.workstreams.find(({ id }) => id === workstreamId)}
                collapsed={collapsedIds.has(item.id)}
                onToggle={() => toggle(item.id)}
                onDismiss={
                  props.answers && !single ? () => controller.dismiss([item.id]) : undefined
                }
              />
            );
          }}
          style={{ maxHeight: props.maxListHeight, flexGrow: 0 }}
          keyboardShouldPersistTaps="handled"
        />
      ) : null}
    </GlassSurface>
  );
}

export function SettlementNotificationOverlay() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the persisted notification catalog only after both catalog and persistence are ready.
  useEffect(() => {
    if (catalog.isReady && snapshot.persistence !== "loading") {
      controller.noteCatalog([...catalog.entries.keys()]);
    }
  }, [catalog, snapshot.persistence]);

  if (snapshot.persistence === "loading") return null;
  const answers = snapshot.visible.filter((entry) => entry.answer !== undefined);
  const settled = snapshot.visible.filter((entry) => entry.answer === undefined);
  const share = answers.length > 0 && settled.length > 0 ? 0.3 : 0.65;
  const maxListHeight = Math.min(560, height * share);

  return (
    <>
      {[...enabledEnvironmentIds(catalog)].map((environmentId) => (
        <EnvironmentObserver
          key={environmentId}
          environmentId={environmentId}
          entries={snapshot.visible}
        />
      ))}
      {snapshot.visible.length > 0 ? (
        <View
          className="absolute inset-x-3 z-[100] gap-2"
          style={{ top: insets.top + APP_BAR_HEIGHT + 8 }}
          pointerEvents="box-none"
        >
          {answers.length > 0 ? (
            <SettlementBanner
              key="answers"
              entries={answers}
              answers
              maxListHeight={maxListHeight}
            />
          ) : null}
          {settled.length > 0 ? (
            <SettlementBanner
              key="settled"
              entries={settled}
              answers={false}
              maxListHeight={maxListHeight}
            />
          ) : null}
        </View>
      ) : null}
    </>
  );
}
