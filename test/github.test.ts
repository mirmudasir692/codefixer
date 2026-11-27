import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  parseGithubRemoteUrl,
  resolveGithubPresets,
  createCodefixerGithubTools,
  detectGithubRepoContext,
} from "../src/tools/github.js";
import { toolsByName } from "../src/tools/index.js";

describe("parseGithubRemoteUrl", () => {
  test("parses HTTPS GitHub URLs with and without .git", () => {
    assert.deepEqual(parseGithubRemoteUrl("https://github.com/mirmudasir692/codefixer.git"), {
      owner: "mirmudasir692",
      repo: "codefixer",
    });
    assert.deepEqual(parseGithubRemoteUrl("https://github.com/vercel-labs/github-tools/"), {
      owner: "vercel-labs",
      repo: "github-tools",
    });
  });

  test("parses SSH GitHub URLs", () => {
    assert.deepEqual(parseGithubRemoteUrl("git@github.com:mirmudasir692/codefixer.git"), {
      owner: "mirmudasir692",
      repo: "codefixer",
    });
  });

  test("returns null for non-GitHub URLs", () => {
    assert.equal(parseGithubRemoteUrl("https://gitlab.com/org/repo.git"), null);
    assert.equal(parseGithubRemoteUrl("not-a-url"), null);
  });
});

describe("resolveGithubPresets", () => {
  test("defaults to code-review and pr-author when unset or invalid", () => {
    assert.deepEqual(resolveGithubPresets(undefined), ["code-review", "pr-author"]);
    assert.deepEqual(resolveGithubPresets("invalid-preset"), ["code-review", "pr-author"]);
  });

  test("parses comma-separated valid presets", () => {
    assert.deepEqual(resolveGithubPresets("ci-ops, issue-triage, unknown"), [
      "ci-ops",
      "issue-triage",
    ]);
  });
});

describe("createCodefixerGithubTools", () => {
  test("wraps @github-tools/sdk tools into Mirascope tools without needing a token at init", () => {
    const tools = createCodefixerGithubTools({
      preset: "code-review",
      token: async () => "test-token",
      context: { owner: "mirmudasir692", repo: "codefixer" },
    });

    assert.ok(tools.getPullRequest);
    assert.ok(tools.listPullRequestFiles);
    assert.ok(tools.getCommit);
    assert.ok(tools.compareCommits);
    assert.equal(typeof tools.getPullRequest.execute, "function");
  });

  test("registers GitHub tools in the global tool registry", () => {
    assert.ok(toolsByName.getRepository);
    assert.ok(toolsByName.listPullRequests);
    assert.ok(toolsByName.createPullRequest);
  });

  test("detects current repo context from local git origin", () => {
    const ctx = detectGithubRepoContext();
    assert.deepEqual(ctx, { owner: "mirmudasir692", repo: "codefixer" });
  });
});
