import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  environmentSupportsPersonalAlwaysShow,
  isPersonalThreadAlwaysShow,
  type PersonalThreadRef,
  type PersonalWorkstreamsController,
} from "@t3tools/client-runtime/jones/workstreams/personal";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { personalWorkstreamsController } from "../../state/workstreamsPersonal";
import { showPersonalFailure } from "./personalNotifications";

export function readPersonalThreadAlwaysShowState(thread: PersonalThreadRef): {
  readonly supported: boolean;
  readonly isAlwaysShow: boolean;
} {
  if (typeof appAtomRegistry.get !== "function") {
    return { supported: false, isAlwaysShow: false };
  }
  const state = appAtomRegistry.get(personalWorkstreamsController.state);
  return {
    supported: environmentSupportsPersonalAlwaysShow(state, thread.environmentId),
    isAlwaysShow: isPersonalThreadAlwaysShow(state, thread),
  };
}

export async function togglePersonalThreadAlwaysShow(input: {
  readonly controller?: Pick<PersonalWorkstreamsController, "setAlwaysShow">;
  readonly thread: PersonalThreadRef;
  readonly alwaysShow: boolean;
  readonly isSettled?: boolean;
}): Promise<boolean> {
  const controller = input.controller ?? personalWorkstreamsController;
  if (!controller.setAlwaysShow) return false;
  if (input.alwaysShow && input.isSettled) {
    ThreadUndo.invalidate(
      "settle",
      scopedThreadKey(scopeThreadRef(input.thread.environmentId, input.thread.id)),
    );
  }
  const result = await controller.setAlwaysShow(input.thread, input.alwaysShow);
  if (!result.ok) {
    showPersonalFailure(result.failure);
    return false;
  }
  return true;
}
