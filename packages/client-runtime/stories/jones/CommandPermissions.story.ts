import { AuthAccessWriteScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, it } from "@effect/vitest";

import * as Story from "../../testkit/story/Story.ts";

const { Commands } = Story;

describe("Spec: Jones thread handoff and feedback command permissions", () => {
  it.effect.each([WS_METHODS.agentFeedbackAnswerRequest, WS_METHODS.threadHandoffCancel] as const)(
    "requires thread operation for %s",
    (method) => {
      const target = Commands.host("target", { label: "Target Host" });
      return Story.make({ name: `jones-operate-${method}`, hosts: [target] })(
        Commands.connect(target),
        Commands.grant(target, []),
        Commands.expectDenied(target, method, {
          requiredPermission: AuthOrchestrationOperateScope,
        }),
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.expectAllowed(target, method),
      );
    },
  );

  it.effect.each([WS_METHODS.threadHandoffStart, WS_METHODS.threadHandoffAdopt] as const)(
    "requires both thread operation and access management for %s",
    (method) => {
      const target = Commands.host("target", { label: "Target Host" });
      return Story.make({ name: `jones-operate-and-access-${method}`, hosts: [target] })(
        Commands.connect(target),
        Commands.grant(target, [AuthOrchestrationOperateScope]),
        Commands.expectDenied(target, method, { requiredPermission: AuthAccessWriteScope }),
        Commands.grant(target, [AuthAccessWriteScope]),
        Commands.expectDenied(target, method, {
          requiredPermission: AuthOrchestrationOperateScope,
        }),
        Commands.grant(target, [AuthOrchestrationOperateScope, AuthAccessWriteScope]),
        Commands.expectAllowed(target, method),
      );
    },
  );
});
