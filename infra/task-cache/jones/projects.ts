import * as Identity from "./identity.ts";

const origin = "https://jones-task-cache.jacejones1313.workers.dev";
const legacyProject = { slug: Identity.scopeId, legacy: true } as const;

function expansion(
  slug: string,
  name: string,
  repositoryId: number,
  visibility: "public" | "private",
  workflows: readonly string[],
) {
  const repository = `Jones-Systems/${name}`;
  const branch = Identity.repository.branch;
  return {
    slug,
    legacy: false as const,
    endpoint: `${origin}/projects/${slug}`,
    repository,
    repositoryId,
    repositoryOwnerId: Number(Identity.repository.repositoryOwnerId),
    branch,
    visibility,
    allowedWriterWorkflowRefs: workflows.map(
      (file) => `${repository}/.github/workflows/${file}.yml@${branch}`,
    ),
    entriesPerKey: 1,
    byteLimit: 256 * 1024 * 1024,
  };
}

const expansionProjects = [
  expansion("codex-v3", "Codex-V3", 1335375304, "private", ["test"]),
  expansion("hq", "HQ", 1426280211, "public", [
    "foundation",
    "design-sections",
    "cli-planner",
    "social-service",
  ]),
  expansion("host-tooling", "host-tooling", 1399772673, "private", ["ci"]),
  expansion("universal-agents", "Universal-Agents", 1343229293, "private", ["lean-delivery"]),
  expansion("do-they-suck", "Do-They-Suck", 1407245279, "private", ["ci"]),
  expansion("frontend-development", "Frontend-Development", 1403726757, "private", ["ci"]),
] as const;

export type ExpansionProject = (typeof expansionProjects)[number];

export function findProject(slug: string) {
  return slug === legacyProject.slug
    ? legacyProject
    : expansionProjects.find((project) => project.slug === slug);
}
