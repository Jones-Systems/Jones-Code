// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const canonicalize = (input: string): string => {
  let candidate = NodePath.resolve(input);
  const missing: string[] = [];
  while (true) {
    try {
      return NodePath.join(NodeFS.realpathSync(candidate), ...missing);
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
      const parent = NodePath.dirname(candidate);
      if (parent === candidate) throw cause;
      missing.unshift(NodePath.basename(candidate));
      candidate = parent;
    }
  }
};

const contains = (root: string, candidate: string): boolean => {
  const relative = NodePath.relative(root, candidate);
  return (
    relative === "" ||
    (!NodePath.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${NodePath.sep}`))
  );
};

export const validateNativeStoreAuthorityPath = (
  baseDir: string,
  authorityStateDir: string,
): void => {
  const authority = canonicalize(authorityStateDir);
  for (const protectedRoot of ["userdata", "dev", NodePath.join("runtime", "db-backup")]) {
    const root = canonicalize(NodePath.join(baseDir, protectedRoot));
    if (contains(root, authority) || contains(authority, root)) {
      throw new Error("Native authority directory overlaps application state or rollback backups.");
    }
  }
};
