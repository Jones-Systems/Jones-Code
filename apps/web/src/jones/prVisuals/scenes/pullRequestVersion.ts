// oxlint-disable t3code/no-untranslated-copy -- Fixed English scene data, selectors and diagnostics.
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { page } from "vite-plus/test/browser";

import { answerRpc, PROJECT_ID, updateFakeServerConfig } from "../../../../test/fakeEnvironment";
import type { VisualScene } from "../kit/sdk";

const repository = "Jones-Systems/Jones-Code";
const build = "9464262bf08d98a798d2d0b31bef39a30c319d24";
const later = "1d5c39e42743644a2b504620bc7649d7123c2708";
const url = (number: number) => `https://github.com/${repository}/pull/${number}`;
const examples = [
  {
    number: 2265,
    sha: build,
    title: "Explain blocked installs",
    label: "In your version",
    key: "included",
  },
  {
    number: 2267,
    sha: later,
    title: "Resume work after a write moves",
    label: "Not in your version yet",
    key: "excluded",
  },
  {
    number: 2260,
    title: "Share sidebar profiles with the composer",
    label: "Can't tell if it's in your version",
    key: "unknown",
  },
] as const;

export const pullRequestVersion: VisualScene = {
  id: "pullRequestVersion",
  title: "Running version in the chat pull request preview",
  async run(ctx) {
    await ctx.prepare({ width: 1280, height: 800, theme: ctx.theme });
    using _previews = answerRpc(
      WS_METHODS.pullRequestsPreview,
      ({ number }: { number: number }) => {
        const item = examples.find((example) => example.number === number);
        if (item === undefined) throw new Error(`Unexpected pull request ${number}`);
        return Effect.succeed({
          projectId: PROJECT_ID,
          repository,
          number,
          title: item.title,
          url: url(number),
          state: "merged",
          isDraft: false,
          author: { login: "example", name: "Example Contributor", avatarUrl: null },
          createdAt: "2026-03-14T19:12:28.000Z",
          ...("sha" in item ? { mergeCommitSha: item.sha } : {}),
        });
      },
    );

    const threadId = `pr-version-${ctx.theme}`;
    await ctx.mountApp({
      threads: [
        {
          id: threadId,
          title: "Check my running version",
          exchanges: [
            {
              user: "Which changes are in my version?",
              assistant: examples
                .map((item) => `- [PR #${item.number}](${url(item.number)})`)
                .join("\n"),
            },
          ],
        },
      ],
      route: { threadId },
      http: (path, fallback) =>
        path === "/api/jones-updates/source-relation"
          ? Promise.resolve(
              Response.json({
                repository,
                base: build,
                head: later,
                relation: "ahead",
                observedAt: "2026-03-17T19:12:28.000Z",
              }),
            )
          : fallback(),
    });
    await updateFakeServerConfig((config) => ({
      ...config,
      environment: { ...config.environment, jonesSource: { repository, sha: build, tree: build } },
    }));

    for (const item of examples) {
      const link = page.getByRole("link", { name: `PR #${item.number}`, exact: true });
      await ctx.waitForVisible(link, { label: `the link to PR #${item.number}` });
      await link.hover();
      await ctx.captureAnchored(item.key, {
        title: item.label,
        anchor: page.getByText(item.title, { exact: true }),
        target: page.getByText(item.label, { exact: true }),
        absentOnBaseReason: "The hover card does not show running-version status.",
        selector: '[data-slot="preview-card-popup"]',
        keepPointer: true,
      });
      await link.unhover();
    }
  },
};
