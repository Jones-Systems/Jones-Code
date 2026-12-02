import { CommandId, type RemoteAdmissionRecord } from "@t3tools/contracts";
import * as Context from "effect/Context";

export const LinkedQuestionAnswerCommand = Context.Reference<CommandId | undefined>(
  "t3/jones/remoteAdmissionIntegration/LinkedQuestionAnswerCommand",
  { defaultValue: () => undefined },
);

export const questionAnswerCommandId = (
  admission: Pick<RemoteAdmissionRecord, "id" | "bindingDigest">,
) => CommandId.make(`command:linked-question-answer:${admission.id}:${admission.bindingDigest}`);
