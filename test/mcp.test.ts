import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ToolRegistry } from "../src/core/registry.js";
import {
  McpManager,
  expandEnvVars,
  loadMcpConfig,
  normalizeMcpCallResult,
  sanitizeMcpIdentifier,
  truncateText,
} from "../src/mcp/index.js";
import { registerDirectMcpTools } from "../src/tools/mcp.js";

const FIXTURE_SERVER = path.resolve("test/fixtures/mcp-echo-server.ts");
const TSX_BIN = path.resolve("node_modules/.bin/tsx");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("MCP unit helpers", () => {
  test("expandEnvVars expands present vars and throws on missing vars", () => {
    assert.equal(expandEnvVars("Bearer ${TOK}", { TOK: "abc" }), "Bearer abc");
    assert.throws(
      () => expandEnvVars("Bearer ${MISSING_VAR}", {}),
      /Missing environment variable: MISSING_VAR/,
    );
  });

  test("sanitizeMcpIdentifier normalizes non-identifier characters", () => {
    assert.equal(sanitizeMcpIdentifier("my-server.v1"), "my_server_v1");
    assert.equal(sanitizeMcpIdentifier("get-issue"), "get_issue");
  });

  test("truncateText and normalizeMcpCallResult handle content and truncation", () => {
    const t = truncateText("abcdefghij", 4);
    assert.equal(t.truncated, true);
    assert.match(t.text, /^abcd\n\.\.\. \[truncated 6 chars\]$/);

    const okRes = normalizeMcpCallResult(
      {
        content: [
          { type: "text", text: "hello" },
          { type: "image", mimeType: "image/png", data: "AAAA" },
        ],
      },
      100,
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.error, null);
    assert.match(okRes.text, /hello/);
    assert.match(okRes.text, /\[image: image\/png, 4 base64 chars\]/);

    const errRes = normalizeMcpCallResult(
      { content: [{ type: "text", text: "boom" }], isError: true },
      100,
    );
    assert.equal(errRes.ok, false);
    assert.equal(errRes.error, "boom");
  });

  test("loadMcpConfig merges global and trusted project configs and skips untrusted", async () => {
    const home = await makeTempDir("mcp-home-");
    const repo = await makeTempDir("mcp-repo-");
    await mkdir(path.join(home, ".codefixer"), { recursive: true });
    await mkdir(path.join(repo, ".codefixer"), { recursive: true });

    await writeFile(
      path.join(home, ".codefixer", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { command: "echo", args: ["global"] },
          globalOnly: { command: "echo", args: ["only"] },
        },
      }),
    );

    await writeFile(
      path.join(repo, ".codefixer", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { command: "echo", args: ["project"] },
        },
      }),
    );

    // Declining trust skips project config
    const declined = await loadMcpConfig({
      homeDir: home,
      cwd: repo,
      confirmTrust: async () => false,
    });
    assert.equal(declined.servers.length, 2);
    assert.equal(declined.warnings.length, 1);
    const sharedDeclined = declined.servers.find((s) => s.name === "shared");
    assert.equal(sharedDeclined?.source, "global");

    // Approving trust persists hash and overrides global
    let promptCount = 0;
    const approved = await loadMcpConfig({
      homeDir: home,
      cwd: repo,
      confirmTrust: async () => {
        promptCount += 1;
        return true;
      },
    });
    assert.equal(promptCount, 1);
    const sharedApproved = approved.servers.find((s) => s.name === "shared");
    assert.equal(sharedApproved?.source, "project");

    // Second load with unchanged file does not prompt again
    const cached = await loadMcpConfig({
      homeDir: home,
      cwd: repo,
      confirmTrust: async () => {
        promptCount += 1;
        return true;
      },
    });
    assert.equal(promptCount, 1);
    assert.equal(cached.servers.find((s) => s.name === "shared")?.source, "project");
  });
});

describe("MCP integration (stdio fixture server)", () => {
  test("connects, lists tools, enforces approvals, handles timeouts, and shuts down", async () => {
    const home = await makeTempDir("mcp-int-home-");
    const repo = await makeTempDir("mcp-int-repo-");
    await mkdir(path.join(home, ".codefixer"), { recursive: true });

    await writeFile(
      path.join(home, ".codefixer", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          echo: {
            command: TSX_BIN,
            args: [FIXTURE_SERVER],
            expose: "direct",
          },
          broken: {
            command: "nonexistent-mcp-binary-xyz-12345",
          },
        },
        settings: {
          connectTimeoutMs: 10000,
          callTimeoutMs: 300,
          maxOutputChars: 1000,
        },
      }),
    );

    let confirmCalls = 0;
    let destructiveCalls = 0;
    let allowMutate = false;

    const manager = new McpManager({
      confirm: async () => {
        confirmCalls += 1;
        return allowMutate;
      },
      confirmDestructive: async () => {
        destructiveCalls += 1;
        return false;
      },
    });

    await manager.init({ homeDir: home, cwd: repo });

    try {
      const statuses = manager.getStatuses();
      const echoStatus = statuses.find((s) => s.name === "echo");
      const brokenStatus = statuses.find((s) => s.name === "broken");
      assert.equal(echoStatus?.state, "connected");
      assert.equal(echoStatus?.toolCount, 4);
      assert.equal(brokenStatus?.state, "failed");

      // Read-only tool executes without prompting
      const echoRes = await manager.callTool("echo", "echo", { message: "hi" });
      assert.equal(echoRes.ok, true);
      assert.equal(echoRes.text, "echo:hi");
      assert.equal(confirmCalls, 0);

      // Mutating tool denied -> User denied
      const deniedRes = await manager.callTool("echo", "mutate", { value: "x" });
      assert.equal(deniedRes.ok, false);
      assert.equal(deniedRes.error, "User denied");
      assert.equal(confirmCalls, 1);

      // Mutating tool approved -> succeeds
      allowMutate = true;
      const approvedRes = await manager.callTool("echo", "mutate", { value: "y" });
      assert.equal(approvedRes.ok, true);
      assert.equal(approvedRes.text, "mutated:y");
      assert.equal(confirmCalls, 2);

      // Destructive tool uses confirmDestructive
      const dangerRes = await manager.callTool("echo", "danger", { target: "db" });
      assert.equal(dangerRes.ok, false);
      assert.equal(dangerRes.error, "User denied");
      assert.equal(destructiveCalls, 1);

      // Timeout returns error
      const slowRes = await manager.callTool("echo", "slow", { ms: 1500 });
      assert.equal(slowRes.ok, false);
      assert.match(slowRes.error ?? "", /timed out/i);

      // Direct tool registration in ToolRegistry
      const reg = new ToolRegistry();
      const count = registerDirectMcpTools(reg, manager);
      assert.equal(count, 4);
      const directOut = await reg.execute("mcp__echo__echo", { message: "direct" });
      assert.deepEqual((directOut as { text: string }).text, "echo:direct");
    } finally {
      await manager.shutdownAll();
    }

    assert.equal(manager.getStatuses().length, 0);
  });
});
