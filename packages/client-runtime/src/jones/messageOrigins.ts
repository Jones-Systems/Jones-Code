import type { MessageId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { GuestMessageAttribution } from "@t3tools/contracts/composerContext";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  type IngressProvenance,
  type MessageOrigin,
  type MessageOriginsEvent,
  isVoiceIngressChannel,
} from "@t3tools/contracts/jones/ingressProvenance";
import { MESSAGE_ORIGINS_RPC_METHODS } from "@t3tools/contracts/jones/messageOriginsRpc";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { resolveUserMessagePresentation } from "../userMessage.ts";
import { readMobileDispatcherEnvelope } from "./dispatcher/deriveDispatcherFailureRecovery.ts";
import { createLiveEnvironmentRpcSubscriptionAtomFamily } from "./liveSubscription.ts";

export const MOBILE_UI_INGRESS_PROVENANCE: IngressProvenance = {
  channel: "mobile_ui",
  trustTier: "interactive_authenticated",
  originLabel: mSource(msg("Mobile")),
};

export const supportsMessageIngressProvenance = (
  environment:
    | {
        readonly capabilities?:
          | Pick<ExecutionEnvironmentDescriptor["capabilities"], "supportsMessageIngressProvenance">
          | null
          | undefined;
      }
    | null
    | undefined,
): boolean => environment?.capabilities?.supportsMessageIngressProvenance === true;

export type MessageOriginBadgeKind = "mobile" | "jarvis" | "voice" | "queue";

export interface MessageOriginBadge {
  readonly kind: MessageOriginBadgeKind;
  readonly label: string;
  readonly tooltip: string;
}

export function applyMessageOriginsEvent(
  current: ReadonlyMap<MessageId, MessageOrigin>,
  event: MessageOriginsEvent,
): ReadonlyMap<MessageId, MessageOrigin> {
  if (event.type === "snapshot") {
    const next = new Map<MessageId, MessageOrigin>();
    for (const origin of event.origins) {
      if (!next.has(origin.messageId)) {
        next.set(origin.messageId, origin);
      }
    }
    return next;
  }
  if (current.has(event.origin.messageId)) {
    return current;
  }
  const next = new Map(current);
  next.set(event.origin.messageId, event.origin);
  return next;
}

export function createMessageOriginsAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    subscription: createLiveEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "jones:message-origins:subscribe",
      tag: MESSAGE_ORIGINS_RPC_METHODS.subscribe,
      idleTtlMs: 30_000,
      transform: (events) =>
        events.pipe(
          Stream.mapAccum(
            () => new Map<MessageId, MessageOrigin>() as ReadonlyMap<MessageId, MessageOrigin>,
            (current, event) => {
              const next = applyMessageOriginsEvent(current, event);
              return [next, [next]] as const;
            },
          ),
        ),
    }),
  };
}

const VCP_DIRECT_MESSAGE_PREFIX = "vcp-message-";
const VCP_CONTINUATION_MARKER = "\n\n[voice-control-plane continuation]\n";

function isJarvisLabel(label: string): boolean {
  return /\bjarvis\b/iu.test(label);
}

function isLegacyJarvisDirectMessage(message: {
  readonly id?: string;
  readonly text: string;
  readonly creationSource?: OrchestrationV2CreationSource;
}): boolean {
  if (message.id?.startsWith(VCP_DIRECT_MESSAGE_PREFIX)) return true;
  return message.text.includes(VCP_CONTINUATION_MARKER);
}

/**
 * Resolves an always-visible subtle origin marker for user messages sent from Mobile, Jarvis/voice,
 * or queue ingress. Ordinary desktop/web typed messages, automations, guests, and folded agent
 * messages return `null`.
 */
export function resolveMessageOriginBadge(
  input: {
    readonly origin?: MessageOrigin | undefined;
    readonly message: {
      readonly id?: string;
      readonly role: string;
      readonly text: string;
      readonly createdBy?: OrchestrationV2Actor;
      readonly creationSource?: OrchestrationV2CreationSource;
      readonly scheduledTaskId?: ScheduledTaskId | undefined;
      readonly context?: { readonly guest?: GuestMessageAttribution | undefined } | undefined;
    };
  },
  resolve: M = mSource,
): MessageOriginBadge | null {
  const { origin, message } = input;
  if (message.role !== "user") return null;
  if (resolveUserMessagePresentation(message).attribution !== null) return null;

  if (origin !== undefined) {
    if (origin.channel === "interactive_ui") return null;
    if (isVoiceIngressChannel(origin.channel)) {
      const jarvis = isJarvisLabel(origin.originLabel);
      return {
        kind: jarvis ? "jarvis" : "voice",
        label: origin.originLabel,
        tooltip: resolve(msg`Sent from ${{ origin: origin.originLabel }}`),
      };
    }
    if (origin.channel === "mobile_ui") {
      return {
        kind: "mobile",
        label: origin.originLabel,
        tooltip:
          readMobileDispatcherEnvelope(message.text) !== null && origin.originLabel === "Mobile"
            ? resolve(msg("Sent from Mobile Dispatcher"))
            : resolve(msg`Sent from ${{ origin: origin.originLabel }}`),
      };
    }
    if (origin.channel === "queue_cli") {
      return {
        kind: "queue",
        label: origin.originLabel,
        tooltip: resolve(msg`Sent via ${{ origin: origin.originLabel }}`),
      };
    }
  }

  // Fallback for historical messages or older servers/senders before explicit provenance.
  if (isLegacyJarvisDirectMessage(message)) {
    return {
      kind: "jarvis",
      label: resolve(msg("Jarvis")),
      tooltip: resolve(msg("Sent from Jarvis")),
    };
  }
  if (message.creationSource === "mobile" || readMobileDispatcherEnvelope(message.text) !== null) {
    const fromDispatcher = readMobileDispatcherEnvelope(message.text) !== null;
    return {
      kind: "mobile",
      label: resolve(msg("Mobile")),
      tooltip: fromDispatcher
        ? resolve(msg("Sent from Mobile Dispatcher"))
        : resolve(msg("Sent from Mobile")),
    };
  }
  return null;
}
