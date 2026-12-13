// oxlint-disable effecttsgo/node-builtin-import -- The desktop restore helper runs this command before the server starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import { readJonesBuildSource } from "@t3tools/contracts/jones/fleet-updates";
import packageJson from "../../../package.json" with { type: "json" };
import {
  advanceNativeAuthorityRestore,
  fenceNativeAuthorityRestore,
  nativeStoreAuthorityStateDirForBaseDir,
} from "../../environment/nativeStoreAuthorityPersistence.ts";
import { bundleFileSystem } from "../cloud/qualifiedRuntime.ts";

const MAX_BYTES = 16 * 1024;
const REFUSAL = "Native authority transition refused; reconciliation required.";
const Text = Schema.String.check(Schema.isMaxLength(4096), Schema.isPattern(/^[^\0\r\n]+$/));
const Environment = Text.check(Schema.isMaxLength(512));
const Guard = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("absent") }),
  Schema.Struct({
    kind: Schema.Literal("fenced"),
    environmentId: Environment,
    authorityNamespace: Schema.String.check(
      Schema.isPattern(
        /^t3-native:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    ),
    storeGeneration: Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 }),
    ),
    transitionId: Schema.String.check(
      Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    ),
    recordSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  }),
]);
const binding = {
  protocol: Schema.Literal(1),
  baseDir: Text,
  databasePath: Text,
  environmentId: Environment,
  candidate: Schema.Struct({ version: Text, sourceSha: Text, sourceTree: Text }),
};
const Request = Schema.Union([
  Schema.Struct({ ...binding, operation: Schema.Literal("fence") }),
  Schema.Struct({ ...binding, operation: Schema.Literal("advance"), guard: Guard }),
]);
const decode = Schema.decodeSync(Schema.fromJsonString(Request), { onExcessProperty: "error" });

interface Runtime {
  readonly execPath: string;
  readonly argv: readonly string[];
  readonly build: { readonly version: string; readonly jonesSource?: unknown };
  readonly authorityDirectory: string | undefined;
  readonly electron: string | undefined;
  readonly load?: (id: string) => unknown;
}

function fail(): never {
  throw new Error(REFUSAL);
}

function owned(path: string, directory: boolean, fs = NodeFS): void {
  const stat = fs.lstatSync(path);
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile()) ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o022) !== 0 ||
    fs.realpathSync(path) !== path
  )
    fail();
}

function readIdentity(path: string): string {
  owned(path, false);
  const fd = NodeFS.openSync(path, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW);
  try {
    const stat = NodeFS.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o022) !== 0 ||
      stat.size > 1024
    )
      fail();
    const bytes = Buffer.alloc(stat.size + 1);
    const count = NodeFS.readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== stat.size) fail();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)).trim();
  } finally {
    NodeFS.closeSync(fd);
  }
}

// Rollback can move the candidate. Bind its backend to the executing bundle, never a requested path.
function verifyRuntime(runtime: Runtime, candidate: typeof Request.Type.candidate): void {
  const source = readJonesBuildSource(runtime.build);
  if (
    source === undefined ||
    candidate.version !== runtime.build.version ||
    candidate.sourceSha !== source.sha ||
    candidate.sourceTree !== source.tree
  )
    fail();
  const macOS = NodePath.dirname(runtime.execPath);
  const contents = NodePath.dirname(macOS);
  if (NodePath.basename(macOS) !== "MacOS" || NodePath.basename(contents) !== "Contents") fail();
  owned(NodePath.dirname(contents), true);
  owned(contents, true);
  owned(macOS, true);
  owned(runtime.execPath, false);
  NodeFS.accessSync(runtime.execPath, NodeFS.constants.X_OK);
  const resources = NodePath.join(contents, "Resources");
  owned(resources, true);
  // Electron presents the archive as a virtual directory. Check the physical file instead.
  const archive = NodePath.join(resources, "app.asar");
  owned(archive, false, bundleFileSystem({ electron: runtime.electron }, runtime.load));
  if (runtime.argv[1] !== NodePath.join(archive, "apps/server/dist/bin.mjs")) fail();
}

export function executeNativeAuthorityTransition(bytes: Uint8Array, runtime: Runtime) {
  if (
    bytes.byteLength > MAX_BYTES ||
    runtime.argv.length !== 3 ||
    runtime.argv[2] !== "__jones-native-authority-transition"
  )
    fail();
  const request = decode(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  verifyRuntime(runtime, request.candidate);
  const { baseDir, databasePath, environmentId, operation, protocol } = request;
  if (
    !NodePath.isAbsolute(baseDir) ||
    NodePath.resolve(baseDir) !== baseDir ||
    databasePath !== NodePath.join(baseDir, "userdata/statev2.sqlite")
  )
    fail();
  owned(baseDir, true);
  owned(NodePath.join(baseDir, "userdata"), true);
  owned(databasePath, false);
  if (readIdentity(NodePath.join(baseDir, "userdata/environment-id")) !== environmentId) fail();

  // Only the inherited server setting can select a separate authority directory.
  const directory = nativeStoreAuthorityStateDirForBaseDir(
    baseDir,
    runtime.authorityDirectory ?? "",
  );
  if (operation === "fence")
    return { protocol, operation, guard: fenceNativeAuthorityRestore(directory, environmentId) };
  const state = advanceNativeAuthorityRestore(
    directory,
    environmentId,
    databasePath,
    request.guard,
  );
  return state === null
    ? { protocol, operation, state: "absent" }
    : {
        protocol,
        operation,
        state: "advanced",
        authorityNamespace: state.authority_namespace,
        storeGeneration: state.store_generation,
      };
}

export async function runNativeAuthorityTransition(): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      size += bytes.byteLength;
      if (size > MAX_BYTES) fail();
      chunks.push(bytes);
    }
    const response = executeNativeAuthorityTransition(Buffer.concat(chunks), {
      execPath: process.execPath,
      argv: process.argv,
      build: packageJson,
      authorityDirectory: process.env.T3CODE_NATIVE_AUTHORITY_STATE_DIR,
      electron: process.versions["electron"],
    });
    const output = JSON.stringify(response) + "\n";
    if (Buffer.byteLength(output) > MAX_BYTES) fail();
    process.stdout.write(output);
  } catch {
    process.stderr.write(REFUSAL + "\n");
    process.exitCode = 1;
  }
}
