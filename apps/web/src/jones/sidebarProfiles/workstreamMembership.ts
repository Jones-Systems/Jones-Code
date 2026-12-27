import { threadProfileId } from "@t3tools/client-runtime/jones/sidebarProfiles";
import type {
  PersonalThreadRef,
  PersonalWorkstreamsController,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { msg } from "gt-react";
import { toastManager } from "../../components/ui/toast";
import { stackedThreadToast } from "../../components/ui/toastHelpers";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { showProfileFailure } from "./notices";
import {
  readActiveSidebarProfile,
  readSidebarProfiles,
  selectSidebarProfile,
  sidebarProfilesController,
} from "./state";

/** The server's news about a thread that left a Workstream follows its reply on the same socket. */
const HOLD_AFTER_SAVE_MS = 2_000;

export async function putWorkstreamInProfile(
  workstream: { readonly id: string; readonly name: string },
  profileId: string | null,
  onSaved?: () => void,
): Promise<void> {
  const result = await sidebarProfilesController.assignWorkstreams([workstream.id], profileId);
  if (result.ok) onSaved?.();
  else
    showProfileFailure(
      m(msg`${{ name: workstream.name }} was not moved to the profile`),
      result.reason,
      {
        label: m(msg("Try again")),
        run: () => void putWorkstreamInProfile(workstream, profileId, onSaved),
      },
    );
}

type Create = PersonalWorkstreamsController["create"];
/** The create that joins no profile, by the one that joins the active profile. */
const createWithoutProfile = new WeakMap<Create, Create>();

/**
 * Keeps work in the profile the owner sees it in: a new Workstream joins that profile, and a thread
 * leaving a Workstream stays in the Workstream's profile while the server records that.
 */
export function keepWorkInProfile<C extends PersonalWorkstreamsController>(controller: C): C {
  const profileOf = (thread: PersonalThreadRef) =>
    threadProfileId(readSidebarProfiles(), appAtomRegistry.get(controller.state), thread);
  const create: Create = async (input) =>
    joinProfile(await controller.create(input), readActiveSidebarProfile()?.id ?? null);
  createWithoutProfile.set(create, controller.create);
  return {
    ...controller,
    create,
    createAndAssign: async (thread: PersonalThreadRef, name: string) => {
      const profileId = profileOf(thread) ?? readActiveSidebarProfile()?.id ?? null;
      return joinProfile(await controller.createAndAssign(thread, name), profileId);
    },
    assign: async (thread: PersonalThreadRef, workstreamId: string | null) => {
      const profileId = workstreamId === null ? profileOf(thread) : null;
      if (profileId === null) return controller.assign(thread, workstreamId);
      const release = sidebarProfilesController.holdThreads([thread], profileId);
      try {
        return await controller.assign(thread, null);
      } finally {
        setTimeout(release, HOLD_AFTER_SAVE_MS);
      }
    },
  };
}

type CreateResult = Awaited<ReturnType<Create>>;
function joinProfile(
  result: CreateResult,
  profileId: string | null,
  onSaved?: () => void,
): CreateResult {
  if (!result.ok) return result;
  if (profileId === null) onSaved?.();
  else void putWorkstreamInProfile(result.value, profileId, onSaved);
  return result;
}

/** Says where a new Workstream went when the displayed profile does not show it. */
function announceHiddenWorkstream(
  name: string,
  profileId: string | null,
  displayedProfileId: string | null,
): void {
  if (displayedProfileId === null || displayedProfileId === profileId) return;
  const profile = readSidebarProfiles().profiles.find((entry) => entry.id === profileId)?.name;
  const toast = toastManager.add(
    stackedThreadToast({
      type: "success",
      title:
        profile === undefined
          ? m(msg`${{ name }} was created without a profile`)
          : m(msg`${{ name }} was created in ${{ profile }}`),
      actionProps: {
        children: profile === undefined ? m(msg("Show All")) : m(msg`Show ${{ profile }}`),
        onClick: () => {
          selectSidebarProfile(profile === undefined ? null : profileId);
          toastManager.close(toast);
        },
      },
    }),
  );
}

/** For a form with its own profile choice: a Workstream made there joins that profile instead. */
export function createWorkstreamsIn<C extends PersonalWorkstreamsController>(
  controller: C,
  readProfileId: () => string | null,
  options?: { readonly readDisplayedProfileId: () => string | null },
): C {
  const create = createWithoutProfile.get(controller.create) ?? controller.create;
  return {
    ...controller,
    create: async (input: Parameters<C["create"]>[0]) => {
      const profileId = readProfileId();
      const result = await create(input);
      return joinProfile(
        result,
        profileId,
        result.ok && options
          ? () =>
              announceHiddenWorkstream(
                result.value.name,
                profileId,
                options.readDisplayedProfileId(),
              )
          : undefined,
      );
    },
  };
}
