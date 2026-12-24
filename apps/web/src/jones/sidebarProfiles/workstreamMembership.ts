import { threadProfileId } from "@t3tools/client-runtime/jones/sidebarProfiles";
import type {
  PersonalThreadRef,
  PersonalWorkstreamsController,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import { msg } from "gt-react";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { showProfileFailure } from "./notices";
import { readActiveSidebarProfile, readSidebarProfiles, sidebarProfilesController } from "./state";

/** The server's news about a thread that left a Workstream follows its reply on the same socket. */
const HOLD_AFTER_SAVE_MS = 2_000;

export async function putWorkstreamInProfile(
  workstream: { readonly id: string; readonly name: string },
  profileId: string | null,
): Promise<void> {
  const result = await sidebarProfilesController.assignWorkstreams([workstream.id], profileId);
  if (!result.ok)
    showProfileFailure(
      m(msg`${{ name: workstream.name }} was not moved to the profile`),
      result.reason,
      {
        label: m(msg("Try again")),
        run: () => void putWorkstreamInProfile(workstream, profileId),
      },
    );
}

/**
 * Keeps work in the profile the owner sees it in: a new Workstream joins that profile, and a thread
 * leaving a Workstream stays in the Workstream's profile while the server records that.
 */
export function keepWorkInProfile<C extends PersonalWorkstreamsController>(controller: C): C {
  const profileOf = (thread: PersonalThreadRef) =>
    threadProfileId(readSidebarProfiles(), appAtomRegistry.get(controller.state), thread);
  return {
    ...controller,
    create: async (input: Parameters<C["create"]>[0]) =>
      joinProfile(await controller.create(input), readActiveSidebarProfile()?.id ?? null),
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

type CreateResult = Awaited<ReturnType<PersonalWorkstreamsController["create"]>>;
function joinProfile(result: CreateResult, profileId: string | null): CreateResult {
  if (result.ok && profileId !== null) void putWorkstreamInProfile(result.value, profileId);
  return result;
}

/** The draft picker's controller: a Workstream made there joins the draft's profile instead. */
export function createWorkstreamsIn<C extends PersonalWorkstreamsController>(
  controller: C,
  readProfileId: () => string | null,
): C {
  return {
    ...controller,
    create: async (input: Parameters<C["create"]>[0]) => {
      const profileId = readProfileId();
      const result = await controller.create(input);
      if (result.ok && profileId !== (readActiveSidebarProfile()?.id ?? null))
        void putWorkstreamInProfile(result.value, profileId);
      return result;
    },
  };
}
