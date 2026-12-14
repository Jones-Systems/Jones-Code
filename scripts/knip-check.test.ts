// oxlint-disable effecttsgo/node-builtin-import -- Runs the real Knip CLI against a disposable on-disk project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { expect, it } from "vite-plus/test";

type KnipResult = { status: number | null; output: string };

function withKnipProject(
  verify: (fixture: {
    write(file: string, content: string): void;
    run(): KnipResult;
    uncached(): KnipResult;
  }) => void,
) {
  // Keeping the disposable project here gives it the same Effect installation as the scripts.
  const cwd = NodeFS.mkdtempSync(NodePath.join(import.meta.dirname, ".knip-test-"));
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);
  };
  const run = () => {
    const result = NodeChildProcess.spawnSync(
      NodeProcess.execPath,
      [NodePath.join(import.meta.dirname, "knip-check.ts"), "--cwd", cwd],
      { encoding: "utf8", timeout: 30_000 },
    );
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const uncached = () => {
    NodeFS.rmSync(NodePath.join(cwd, "node_modules"), { recursive: true, force: true });
    return run();
  };
  try {
    write("package.json", JSON.stringify({ private: true, workspaces: ["apps/*"] }));
    write(
      "knip.json",
      JSON.stringify({
        // As in knip.jsonc.
        rules: { types: "off", nsTypes: "off" },
        workspaces: { "apps/web": { entry: ["main.ts"], project: ["**/*.ts"] } },
      }),
    );
    write(
      "apps/web/package.json",
      JSON.stringify({ name: "web", type: "module", dependencies: { effect: "*" } }),
    );
    write(
      "apps/web/tsconfig.json",
      JSON.stringify({
        compilerOptions: { module: "ESNext", moduleResolution: "Bundler", types: [] },
      }),
    );
    write(
      "apps/web/main.ts",
      `
      import "./entry";
      const kept: import("./shape/index").Shape | undefined = undefined;
      console.log(kept);
    `,
    );
    write("apps/web/entry.ts", `export const Value = null as unknown as import("./shape").Shape;`);
    write(
      "apps/web/shape/index.ts",
      `import * as S from "effect/Schema"; export type Shape = typeof S.String;`,
    );
    verify({ write, run, uncached });
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
}

const plainShape = `export type Shape = { id: number };`;

it("matches uncached Knip results after a new file takes over an import", () => {
  withKnipProject(({ write, run, uncached }) => {
    const first = run();
    expect(first.status, first.output).toBe(0);
    expect(run()).toEqual(first);

    // "./shape" now resolves here; entry.ts and shape/index.ts are untouched.
    write("apps/web/shape.ts", plainShape);
    const takenOver = run();
    expect(takenOver.status, takenOver.output).toBe(1);
    expect(takenOver.output).toContain("Value");
    expect(takenOver.output).not.toContain("shape.ts");
    expect(takenOver).toEqual(uncached());
  });
});

it("matches uncached Knip results after an imported type changes", () => {
  withKnipProject(({ write, run, uncached }) => {
    write("apps/web/shape.ts", plainShape);
    const before = run();
    expect(before.status, before.output).toBe(1);
    expect(before.output).toContain("Value");

    write(
      "apps/web/shape.ts",
      `import * as S from "effect/Schema"; export type Shape = typeof S.Number;`,
    );
    const schemaAgain = run();
    expect(schemaAgain.status, schemaAgain.output).toBe(0);
    expect(schemaAgain).toEqual(uncached());
  });
});
