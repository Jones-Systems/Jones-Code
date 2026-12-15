// oxlint-disable effecttsgo/node-builtin-import -- Test configs run before workspace services are available.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

type Entry = "vite" | "vitest" | "playwright";

function readProduct() {
  return NodeChildProcess.execFileSync("/usr/sbin/ioreg", ["-rd1", "-n", "product"], {
    encoding: "utf8",
    timeout: 1_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function singleUnitTest(args: string[], cwd: string) {
  // Accept a literal run only. Watch, browser flags and options that consume a
  // filename can otherwise turn a one-file exception into a whole-suite run.
  const [command, file] = args;
  if (
    args.length !== 2 ||
    command !== "run" ||
    !file ||
    file.startsWith("-") ||
    !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) ||
    /(?:^|[/.])browser\.|[*?{}[\]]/i.test(file)
  )
    return false;
  try {
    const path = NodePath.resolve(cwd, file);
    const relative = NodePath.relative(cwd, path);
    if (relative.startsWith("../") || !NodeFS.lstatSync(path).isFile()) return false;
    // Some server tests drive real Chromium outside Vitest Browser Mode.
    if (/\b(?:playwright|PreviewBrowser|ServerBrowser)\b/.test(NodeFS.readFileSync(path, "utf8")))
      return false;

    // Even an existing filename is a case-insensitive substring filter in Vitest.
    // Check for ambiguity only for the explicit one-file exception.
    const filter = relative.toLowerCase();
    const matches = NodeFS.globSync("**/*.{test,spec}.*", {
      cwd,
      exclude: ["**/node_modules/**", "**/dist/**", "**/dist-electron/**"],
    }).filter((candidate) => candidate.toLowerCase().includes(filter));
    return matches.length === 1 && matches[0] === relative;
  } catch {
    return false;
  }
}

export function shouldBlockLaptopTests(
  entry: Entry,
  {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- This guard runs in the test launcher before Effect starts.
    platform = process.platform,
    env = process.env,
    argv = process.argv,
    cwd = process.cwd(),
    marker = () =>
      NodeFS.existsSync(NodePath.join(NodeOS.homedir(), ".config/jones-code/block-local-tests")),
    product = readProduct,
  } = {},
) {
  if (
    platform !== "darwin" ||
    env.CI !== undefined ||
    env.GITHUB_ACTIONS !== undefined ||
    env.JONES_ALLOW_LAPTOP_TESTS === "all"
  )
    return false;

  const cli = NodePath.basename(argv[1] ?? "");
  const vitest = /^vitest(?:\.m?js)?$/.test(cli);
  const vpTest = cli === "vp" && argv[2] === "test";
  if (entry === "vite" && !vitest && !vpTest && !env.VITEST) return false;

  try {
    if (!marker() && !/"product-name"\s*=\s*<"MacBook/.test(product())) return false;
  } catch {
    return false;
  }

  return !(
    entry === "vite" &&
    env.JONES_ALLOW_LAPTOP_TESTS === "1" &&
    (vitest || vpTest) &&
    singleUnitTest(argv.slice(vpTest ? 3 : 2), cwd)
  );
}

export function guardLaptopTests(entry: Entry) {
  if (!shouldBlockLaptopTests(entry)) return;
  NodeFS.writeSync(
    2,
    [
      "Local Vitest and Playwright runs are blocked on this MacBook.",
      "Use delegate_task with the Mac mini's target.environmentId or run GitHub CI.",
      "With explicit owner permission, prefix one non-browser file run with JONES_ALLOW_LAPTOP_TESTS=1.",
    ].join("\n") + "\n",
  );
  process.exit(1);
}
