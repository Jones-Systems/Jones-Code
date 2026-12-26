import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BROWSER_PROFILE_NAME_MAX_LENGTH,
  INCOGNITO_BROWSER_PROFILE_ID,
  isBuiltInBrowserProfileId,
} from "@t3tools/contracts/browserProfile";
import type { ServerBrowserStoreClass } from "@t3tools/contracts/jones/browserProfiles";
import { useGT, useMessages } from "gt-react";
import { profileLabels } from "./serverProfiles";
import { useEffect, useState } from "react";
import { SettingsSection } from "~/components/settings/settingsLayout";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "~/components/ui/select";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

export function ServerProfilesSettings({
  environmentId,
  host,
}: {
  readonly environmentId: EnvironmentId;
  readonly host: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const query = useEnvironmentQuery(previewEnvironment.listProfiles({ environmentId, input: {} }));
  const { data, refresh } = query;
  const allowed = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const create = useAtomCommand(previewEnvironment.createProfile);
  const rename = useAtomCommand(previewEnvironment.renameProfile);
  const archive = useAtomCommand(previewEnvironment.archiveProfile);
  const setDefault = useAtomCommand(previewEnvironment.setDefaultProfile);
  const setup = useAtomCommand(previewEnvironment.openProfileSetupWindow);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [storeClass, setStoreClass] = useState<ServerBrowserStoreClass>("built-in");
  const profiles = data?.profiles.filter((profile) => !profile.archived) ?? [];
  const labels = profileLabels(profiles);
  const setupOpen = profiles.some((profile) => profile.provisioningState === "setup-open");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Chrome closes outside the renderer. Refresh only while a setup is active.
  useEffect(() => {
    if (!setupOpen) return;
    const timer = window.setInterval(refresh, 3000);
    return () => window.clearInterval(timer);
  }, [setupOpen, refresh]);
  const disabled = busy || !allowed || (query.isPending && !data);
  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (disabled) return;
    setBusy(true);
    setFailure(null);
    const result = await command().finally(() => setBusy(false));
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not update this browser profile.`,
      );
      return;
    }
    setConfirmArchive(null);
    setEditing(null);
    setName("");
    refresh();
  };
  const stores = {
    "built-in": gt`Built-in`,
    "isolated-chrome": gt`Isolated Chrome`,
    "managed-chrome": gt`Managed Chrome`,
  };
  const states = { "setup-open": gt`Setup open`, ready: gt`Ready`, uninitialized: gt`Not set up` };
  const editor = (id: string | null) => (
    <form
      className="flex min-w-0 flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed || (storeClass === "managed-chrome" && !id && !data?.managedChromeAvailable))
          return;
        void run(() =>
          id
            ? rename({ environmentId, input: { profileId: id, name: trimmed } })
            : create({ environmentId, input: { name: trimmed, storeClass } }),
        );
      }}
    >
      <div className="min-w-0 grow basis-40">
        <Input
          autoFocus={id !== null}
          aria-label={id ? gt`New profile name` : gt`Profile name`}
          placeholder={gt`Profile name`}
          maxLength={BROWSER_PROFILE_NAME_MAX_LENGTH}
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={disabled}
        />
      </div>
      {!id ? (
        <Select<ServerBrowserStoreClass>
          value={storeClass}
          onValueChange={(value) => {
            if (value) setStoreClass(value);
          }}
          disabled={disabled}
        >
          <SelectTrigger size="sm" aria-label={gt`Profile storage`}>
            <SelectValue>{stores[storeClass]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {(["built-in", "isolated-chrome", "managed-chrome"] as const).map((value) => (
              <SelectItem
                key={value}
                value={value}
                disabled={value !== "built-in" && !data?.managedChromeAvailable}
              >
                {stores[value]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null}
      <Button size="sm" type="submit" disabled={disabled || !name.trim()}>
        {id ? gt`Save` : gt`Create profile`}
      </Button>
      {id ? (
        <Button
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => {
            setName("");
            setEditing(null);
          }}
        >{gt`Cancel`}</Button>
      ) : null}
    </form>
  );
  return (
    <SettingsSection
      id={`server-browser-profiles-${environmentId}`}
      title={gt`Browser profiles on ${{ host }}`}
      description={gt`Choose a profile when opening a tab. Archiving hides a profile and keeps its data on ${{ host }}.`}
      headerAction={
        <Button
          size="xs"
          variant="ghost"
          disabled={query.isPending && !data}
          onClick={refresh}
        >{gt`Refresh`}</Button>
      }
    >
      {query.error || failure ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive-foreground">
          {query.error ?? failure}
        </p>
      ) : null}
      {!data && !query.error ? (
        <p role="status" className="px-4 py-3 text-sm">{gt`Loading profiles…`}</p>
      ) : null}
      {data ? (
        <div className="space-y-3 px-4 py-3 text-sm">
          {!allowed ? (
            <p>{gt`You need browser access to change profiles on this computer.`}</p>
          ) : null}
          {profiles.length === 0 ? <p>{gt`No active profiles.`}</p> : null}
          {profiles.map((profile, index) => {
            const label = labels[index]!.name;
            const { id } = profile;
            const managed = profile.storeClass === "managed-chrome";
            const active = data.defaultProfileId === id;
            const settingUp = profile.provisioningState === "setup-open";
            return (
              <div key={id} className="space-y-2 border-b border-border pb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <bdi className="min-w-0 font-medium wrap-anywhere">{label}</bdi>
                  <Badge variant="secondary">
                    {id === INCOGNITO_BROWSER_PROFILE_ID
                      ? gt`Temporary`
                      : stores[profile.storeClass]}
                  </Badge>
                  {active ? <Badge variant="outline">{gt`Default profile`}</Badge> : null}
                  {managed && profile.provisioningState ? (
                    <span className="text-xs text-muted-foreground">
                      {states[profile.provisioningState]}
                    </span>
                  ) : null}
                  {managed ? (
                    <span className="text-xs text-muted-foreground">
                      {profile.detected1PasswordExtension
                        ? gt`1Password detected`
                        : gt`1Password not detected`}
                    </span>
                  ) : null}
                </div>
                {editing === id ? (
                  editor(id)
                ) : confirmArchive === id ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs">{gt`Archive ${{ name: label }}? Close all tabs using this profile first. Its data will stay on ${{ host }}.`}</p>
                    <Button
                      variant="outline"
                      size="xs"
                      aria-label={gt`Confirm archive of ${{ name: label }}`}
                      disabled={disabled || settingUp}
                      onClick={() =>
                        void run(() => archive({ environmentId, input: { profileId: id } }))
                      }
                    >{gt`Confirm archive`}</Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      onClick={() => setConfirmArchive(null)}
                    >
                      {gt`Cancel`}
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1">
                    {managed ? (
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={gt`Open setup window on ${{ host }} for ${{ name: label }}`}
                        className="h-auto max-w-full whitespace-normal"
                        disabled={disabled || settingUp || !data.managedChromeAvailable}
                        onClick={() =>
                          void run(() => setup({ environmentId, input: { profileId: id } }))
                        }
                      >{gt`Open setup window`}</Button>
                    ) : null}
                    {!active && !managed && id !== INCOGNITO_BROWSER_PROFILE_ID ? (
                      <Button
                        variant="ghost"
                        size="xs"
                        aria-label={gt`Set default to ${{ name: label }}`}
                        disabled={disabled}
                        onClick={() =>
                          void run(() => setDefault({ environmentId, input: { profileId: id } }))
                        }
                      >{gt`Set default`}</Button>
                    ) : null}
                    {!isBuiltInBrowserProfileId(id) ? (
                      <>
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={gt`Rename ${{ name: label }}`}
                          disabled={disabled}
                          onClick={() => {
                            setConfirmArchive(null);
                            setEditing(id);
                            setName(profile.name);
                          }}
                        >{gt`Rename`}</Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          aria-label={gt`Archive ${{ name: label }}`}
                          disabled={disabled || settingUp}
                          onClick={() => setConfirmArchive(id)}
                        >{gt`Archive`}</Button>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
            );
          })}
          {editing === null ? (
            <>
              {editor(null)}
              <p className="text-xs text-muted-foreground">
                {storeClass === "managed-chrome"
                  ? gt`Create the profile, then open its setup window on ${{ host }} to sign in. Installing 1Password is optional.`
                  : storeClass === "isolated-chrome"
                    ? gt`Use Google Chrome on ${{ host }} with a separate profile that starts signed out.`
                    : gt`Use the built-in browser with separate browsing data on ${{ host }}.`}
              </p>
            </>
          ) : null}
          {!data.managedChromeAvailable ? (
            <p className="text-xs text-muted-foreground">{gt`Managed Chrome requires Google Chrome in Applications and an active Mac desktop session.`}</p>
          ) : profiles.some((profile) => profile.storeClass === "managed-chrome") ? (
            <p className="text-xs text-muted-foreground">{gt`Close all tabs using a profile before setup. Quit Chrome (⌘Q) on ${{ host }} to resume streamed browsing. Sign-ins stay on ${{ host }}.`}</p>
          ) : null}
          {storeClass === "managed-chrome" ||
          profiles.some((profile) => profile.storeClass === "managed-chrome") ? (
            <p className="text-xs text-muted-foreground">
              {gt`Managed Chrome is never the agent default. Agents can use it only when explicitly selected or already open in a thread tab. Private sign-in blocks agents from that tab.`}
            </p>
          ) : null}
        </div>
      ) : null}
    </SettingsSection>
  );
}
