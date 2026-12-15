interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
}

export const TEST_FILE: RegExp;
export function splitTests(tests: Iterable<string>): {
  vitestTests: Array<string>;
  nodeTests: Array<string>;
};

export function requiresFullQualification(files: ReadonlyArray<string> | null): boolean;

// decide()'s arguments with the Jones undeclared cross-workspace reads applied.
export function selectionInputs(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
): [files: Array<string> | null, packages: Array<WorkspacePackage>, full: boolean];

export function ciNotes(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
): Array<string>;
