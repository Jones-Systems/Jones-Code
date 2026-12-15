import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

const digest = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export function caseResults(report, projectRoot) {
  if (
    report.success !== true ||
    report.numFailedTests !== 0 ||
    !Array.isArray(report.testResults)
  ) {
    throw new Error("Expected a passing Vitest JSON report");
  }
  const files = new Map();
  for (const module of report.testResults) {
    const file = NodePath.relative(projectRoot, NodePath.resolve(projectRoot, module.name));
    if (
      !file ||
      file.startsWith("../") ||
      NodePath.isAbsolute(file) ||
      files.has(file) ||
      !Array.isArray(module.assertionResults)
    ) {
      throw new Error("Invalid or duplicate test module " + module.name);
    }
    const cases = module.assertionResults.map((test) => {
      if (
        !Array.isArray(test.ancestorTitles) ||
        !test.ancestorTitles.every((title) => typeof title === "string") ||
        typeof test.title !== "string" ||
        !["passed", "pending", "skipped", "todo", "disabled"].includes(test.status)
      ) {
        throw new Error("Invalid test case result in " + file);
      }
      return JSON.stringify([test.ancestorTitles, test.title, test.status]);
    });
    files.set(file, { cases: cases.length, caseDigest: digest(JSON.stringify(cases.sort())) });
  }
  if ([...files.values()].reduce((total, file) => total + file.cases, 0) !== report.numTotalTests) {
    throw new Error("Vitest report case totals do not reconcile");
  }
  return files;
}
