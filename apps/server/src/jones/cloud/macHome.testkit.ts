// oxlint-disable effecttsgo/node-builtin-import -- server code uses Node built-ins directly
// A synthetic Mac service home and its builds. Nothing here is a real app, signature or service.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { AD_HOC_MAC_WORKFLOW, type DesktopMacWorkflow } from "./macBuild.ts";
import {
  currentQualifiedRuntimeBinding,
  QUALIFIED_RUNTIME_RECEIPT,
  qualifiedPayloadDigest,
  stageQualifiedRuntime,
  type QualifiedRuntimeArtifact,
} from "./qualifiedRuntime.ts";

export const macHost = { platform: "darwin", architecture: "arm64" } as const;
export const INSTALLED_VERSION = "0.1.0-preview.20270101.100.1";
export const INSTALLED_SOURCE = "c".repeat(40);
export const NEXT_SOURCE = "a".repeat(40);

export interface MacBuildFixture {
  readonly workflow: DesktopMacWorkflow;
  readonly source: string;
  readonly version: string;
}

const receipt = (build: MacBuildFixture) => ({
  repository: "Jones-Systems/Jones-Code" as const,
  channel: "jones-main" as const,
  version: build.version,
  sourceSha: build.source,
  sourceTree: "b".repeat(40),
  installedSourceSha: INSTALLED_SOURCE,
  runId: 101,
  runAttempt: 1,
  artifactId: 102,
  workflow: build.workflow,
  artifactDigest: `sha256:${"d".repeat(64)}`,
  archiveSha256: "e".repeat(64),
  ...macHost,
});

async function writePayload(directory: string): Promise<void> {
  const contents = NodePath.join(directory, "Jones Code.app", "Contents");
  await NodeFSP.mkdir(contents, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(contents, "CodeResources"), "synthetic stapled ticket");
  await NodeFSP.writeFile(NodePath.join(directory, "t3"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
}

const versionDirectory = (base: string, version: string) =>
  NodePath.join(base, "runtime", "versions", version);

/** Puts an enrolled build in the home without selecting it. */
export async function writeMacBuild(base: string, build: MacBuildFixture): Promise<void> {
  const directory = versionDirectory(base, build.version);
  await writePayload(directory);
  const artifact = receipt(build);
  await NodeFSP.writeFile(
    NodePath.join(directory, QUALIFIED_RUNTIME_RECEIPT),
    JSON.stringify({
      ...artifact,
      protocol: 1,
      payloadSha256: await qualifiedPayloadDigest(directory, "darwin", build.workflow),
    }),
    { mode: 0o600 },
  );
}

export async function writeMacState(
  base: string,
  activeVersion: string,
  updateId?: string,
): Promise<void> {
  await NodeFSP.writeFile(
    NodePath.join(base, "runtime", "service-state.json"),
    JSON.stringify({
      protocol: 4,
      activeVersion,
      ...(updateId === undefined
        ? {}
        : {
            update: {
              id: updateId,
              fromVersion: activeVersion,
              targetVersion: "0.1.0-preview.20270101.999.1",
              status: "rolled-back",
              reason: "fixture",
            },
          }),
    }),
    { mode: 0o600 },
  );
}

export async function makeMacHome(
  workflow: DesktopMacWorkflow = AD_HOC_MAC_WORKFLOW,
): Promise<{ readonly base: string; readonly home: string; readonly remove: () => Promise<void> }> {
  const home = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "jones-mac-home-")),
  );
  const base = NodePath.join(home, "service");
  await NodeFSP.mkdir(NodePath.join(base, "runtime"), { recursive: true, mode: 0o700 });
  await writeMacBuild(base, { workflow, source: INSTALLED_SOURCE, version: INSTALLED_VERSION });
  await writeMacState(base, INSTALLED_VERSION);
  await NodeFSP.mkdir(NodePath.join(base, "userdata"));
  await NodeFSP.writeFile(NodePath.join(base, "userdata", "statev2.sqlite"), "untouched state");
  await NodeFSP.writeFile(NodePath.join(base, "userdata", "environment-id"), "fixture-mac");
  return { base, home, remove: () => NodeFSP.rm(home, { recursive: true, force: true }) };
}

export const macBinding = (base: string, version = INSTALLED_VERSION) =>
  currentQualifiedRuntimeBinding(base, version, macHost);

/** Stages `build` as a finished download would have left it. */
export async function stageMacBuild(base: string, build: MacBuildFixture) {
  const payload = NodePath.join(NodePath.dirname(base), `candidate-${build.version}`);
  await writePayload(payload);
  const artifact: QualifiedRuntimeArtifact = { ...receipt(build), payloadDirectory: payload };
  return stageQualifiedRuntime({
    artifact,
    binding: await macBinding(base),
    host: macHost,
    validate: async () => {},
  });
}
