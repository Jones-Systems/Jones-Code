import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

interface Held {
  readonly generation: string;
  readonly byTool: Map<string, { readonly value: unknown }>;
}

/**
 * Answers a linked environment gave that hold until it restarts. They are kept per link generation
 * and dropped together: a peer that updates comes back as a new process, which ends its session.
 */
export const makeSessionAnswers = () => {
  const environments = new Map<EnvironmentId, Held>();
  const heldFor = (environmentId: EnvironmentId, generation: string) => {
    const current = environments.get(environmentId);
    if (current?.generation === generation) return current;
    const next: Held = { generation, byTool: new Map() };
    environments.set(environmentId, next);
    return next;
  };
  return {
    read: (environmentId: EnvironmentId, generation: string, tool: string) => {
      const held = environments.get(environmentId);
      return held?.generation === generation ? held.byTool.get(tool) : undefined;
    },
    /** Take this before a call. A reply that arrives after the answers were dropped is not kept. */
    recorder: (environmentId: EnvironmentId, generation: string) => {
      const held = heldFor(environmentId, generation);
      return (tool: string, value: unknown) => {
        if (environments.get(environmentId) === held) held.byTool.set(tool, { value });
      };
    },
    forget: (environmentId: EnvironmentId) => {
      environments.delete(environmentId);
    },
  };
};
