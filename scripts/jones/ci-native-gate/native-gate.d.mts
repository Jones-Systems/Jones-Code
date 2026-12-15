export interface GateProfile {
  readonly workflow: string;
  readonly executedTests: readonly string[];
  readonly lockfileImporters: readonly string[];
  readonly directPatterns?: readonly string[];
}
export const GATE_PREFIX: string;
export const PROFILES: Readonly<Record<"desktop-artifact" | "thread-monitor", GateProfile>>;
export function globToRegExp(pattern: string): RegExp;
export function pullRequestPaths(workflowText: string): string[];
export function isTestOnly(path: string): boolean;
export interface ParsedLockfile {
  readonly sections: Map<string, string>;
  readonly importers: Map<string, string>;
  readonly importerEdges: Map<string, Array<{ link?: string; key?: string }>>;
  readonly packages: Map<string, string>;
  readonly snapshots: Map<string, string>;
  readonly snapshotEdges: Map<string, string[]>;
}
export function parseLockfile(text: string): ParsedLockfile;
export function lockfileClosure(
  lockfile: ParsedLockfile,
  roots: readonly string[],
): { importers: Set<string>; identities: Set<string> };
export function lockfileImpact(
  baseText: string,
  headText: string,
  roots: readonly string[],
): { impact: boolean; reason: string };
export function decide(input: {
  profile: string;
  workflowText: string;
  paths: readonly string[];
  read: (side: "base" | "head", path: string) => string | null;
}): { macos: boolean; reasons: string[] };
export function main(argv?: string[]): void;
