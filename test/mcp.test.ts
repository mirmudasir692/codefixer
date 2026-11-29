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
  searchMcpCache,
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

  test("searchMcpCache matches keywords across server, tool, and description", () => {
    const matches = searchMcpCache(
      {
        playwright: {
          updatedAt: "2026-01-01T00:00:00.000Z",
          tools: [
            {
              server: "playwright",
              name: "browser_screenshot",
              description: "Take a PNG screenshot of the current page",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
        postgres: {
          updatedAt: "2026-01-01T00:00:00.000Z",
          tools: [
            {
              server: "postgres",
              name: "query",
              description: "Run read-only SQL query",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      },
      "screenshot png",
    );
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.server, "playwright");
    assert.equal(matches[0]?.tool, "browser_screenshot");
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

    const declined = await loadMcpConfig({
      homeDir: home,
      cwd: repo,
      confirmTrust: async () => false,
    });
    assert.equal(declined.servers.length, 2);
    assert.equal(declined.warnings.length, 1);
    assert.equal(declined.servers.find((s) => s.name === "shared")?.source, "global");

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
    assert.equal(approved.servers.find((s) => s.name === "shared")?.source, "project");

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

describe("MCP lazy discovery, caching, approvals, and idle reaping", () => {
  test("does not connect lazy servers at startup, caches tools on inspect, and connects on demand", async () => {
    const home = await makeTempDir("mcp-int-home-");
    const repo = await makeTempDir("mcp-int-repo-");
    await mkdir(path.join(home, ".codefixer"), { recursive: true });

    await writeFile(
      path.join(home, ".codefixer", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          lazyEcho: {
            description: "Echo and test fixture server",
            command: TSX_BIN,
            args: [FIXTURE_SERVER],
          },
          eagerDirect: {
            description: "Direct eager echo server",
            command: TSX_BIN,
            args: [FIXTURE_SERVER],
            expose: "direct",
          },
          brokenLazy: {
            description: "Broken binary",
            command: "nonexistent-mcp-binary-xyz-12345",
          },
        },
        settings: {
          connectTimeoutMs: 10000,
          callTimeoutMs: 300,
          maxOutputChars: 1000,
          idleTimeoutMs: 600000,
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
      // At startup: lazy servers remain idle, direct/eager server is connected
      const catalog = manager.getCatalog();
      assert.equal(catalog.find((c) => c.name === "lazyEcho")?.connected, false);
      assert.equal(catalog.find((c) => c.name === "brokenLazy")?.connected, false);
      assert.equal(catalog.find((c) => c.name === "eagerDirect")?.connected, true);

      // STEP 1: inspectServer connects lazyEcho on demand and populates cache
      const inspected = await manager.inspectServer("lazyEcho");
      assert.equal(inspected.ok, true);
      assert.equal(inspected.tools.length, 4);
      assert.equal(manager.getCatalog().find((c) => c.name === "lazyEcho")?.connected, true);

      // Read-only tool executes without prompting
      const echoRes = await manager.callTool("lazyEcho", "echo", { message: "hi" });
      assert.equal(echoRes.ok, true);
      assert.equal(echoRes.text, "echo:hi");
      assert.equal(confirmCalls, 0);

      // Mutating tool denied -> User denied
      const deniedRes = await manager.callTool("lazyEcho", "mutate", { value: "x" });
      assert.equal(deniedRes.ok, false);
      assert.equal(deniedRes.error, "User denied");
      assert.equal(confirmCalls, 1);

      // Mutating tool approved -> succeeds
      allowMutate = true;
      const approvedRes = await manager.callTool("lazyEcho", "mutate", { value: "y" });
      assert.equal(approvedRes.ok, true);
      assert.equal(approvedRes.text, "mutated:y");
      assert.equal(confirmCalls, 2);

      // Destructive tool uses confirmDestructive
      const dangerRes = await manager.callTool("lazyEcho", "danger", { target: "db" });
      assert.equal(dangerRes.ok, false);
      assert.equal(dangerRes.error, "User denied");
      assert.equal(destructiveCalls, 1);

      // Timeout returns error
      const slowRes = await manager.callTool("lazyEcho", "slow", { ms: 1500 });
      assert.equal(slowRes.ok, false);
      assert.match(slowRes.error ?? "", /timed out/i);

      // Broken lazy server fails only when called
      const brokenRes = await manager.callTool("brokenLazy", "anything", {});
      assert.equal(brokenRes.ok, false);
      assert.ok(brokenRes.error && brokenRes.error.length > 0);

      // Direct tool registration in ToolRegistry
      const reg = new ToolRegistry();
      const count = registerDirectMcpTools(reg, manager);
      assert.equal(count, 4);
      const directOut = await reg.execute("mcp__eagerDirect__echo", { message: "direct" });
      assert.equal((directOut as { text: string }).text, "echo:direct");
    } finally {
      await manager.shutdownAll();
    }

    // Fresh manager reads persisted cache without connecting lazyEcho
    const manager2 = new McpManager({ confirm: async () => true });
    await manager2.init({ homeDir: home, cwd: repo });
    try {
      const cat2 = manager2.getCatalog();
      const lazyCat = cat2.find((c) => c.name === "lazyEcho");
      assert.equal(lazyCat?.connected, false);
      assert.equal(lazyCat?.cached, true);
      assert.equal(lazyCat?.toolCount, 4);

      // STEP 2: searchCache finds tool without starting process
      const cacheMatches = manager2.searchCache("mutating");
      assert.ok(cacheMatches.some((m) => m.server === "lazyEcho" && m.tool === "mutate"));
      assert.equal(manager2.getCatalog().find((c) => c.name === "lazyEcho")?.connected, false);

      // STEP 3: callTool auto-connects lazyEcho on demand
      const autoRes = await manager2.callTool("lazyEcho", "echo", { message: "auto" });
      assert.equal(autoRes.ok, true);
      assert.equal(autoRes.text, "echo:auto");
      assert.equal(manager2.getCatalog().find((c) => c.name === "lazyEcho")?.connected, true);

      // Idle reaper disconnects lazyEcho but keeps eagerDirect connected
      const reaped = await manager2.reapIdleConnections(Date.now() + 700_000);
      assert.ok(reaped.includes("lazyEcho"));
      assert.ok(!reaped.includes("eagerDirect"));
      assert.equal(manager2.getCatalog().find((c) => c.name === "lazyEcho")?.connected, false);
      assert.equal(manager2.getCatalog().find((c) => c.name === "eagerDirect")?.connected, true);
    } finally {
      await manager2.shutdownAll();
    }
  });
});
