import { rm } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertAllowedBrowserUrl,
  BrowserManager,
  type PlaywrightBrowserLike,
  type PlaywrightConsoleMessageLike,
  type PlaywrightContextLike,
  type PlaywrightPageLike,
  type PlaywrightRequestLike,
  type PlaywrightResponseLike,
} from "../src/browser/index.js";
import { registry } from "../src/core/registry.js";
import "../src/tools/index.js";

interface MockPageHarness {
  page: PlaywrightPageLike;
  emitConsole: (type: string, text: string) => void;
  emitPageError: (err: Error) => void;
  emitRequestFailed: (url: string, method: string, errorText: string) => void;
  emitResponse: (url: string, method: string, status: number, statusText?: string) => void;
  wasClosed: () => boolean;
}

function createMockPageHarness(): MockPageHarness {
  const consoleListeners: Array<(msg: PlaywrightConsoleMessageLike) => void> = [];
  const pageErrorListeners: Array<(err: Error) => void> = [];
  const requestFailedListeners: Array<(req: PlaywrightRequestLike) => void> = [];
  const responseListeners: Array<(res: PlaywrightResponseLike) => void> = [];

  let currentUrl = "about:blank";
  let closed = false;

  const page: PlaywrightPageLike = {
    goto: async (url) => {
      currentUrl = url;
      return {
        status: () => 200,
        statusText: () => "OK",
        url: () => url,
        request: () => ({ method: () => "GET" }),
      };
    },
    title: async () => "Mock App",
    url: () => currentUrl,
    setViewportSize: async () => undefined,
    evaluate: async <T>() => "Hello World" as unknown as T,
    screenshot: async () => Buffer.from("fake-png-bytes"),
    locator: () => ({
      screenshot: async () => Buffer.from("fake-element-png"),
    }),
    on: (event: string, listener: unknown) => {
      if (event === "console") {
        consoleListeners.push(listener as (msg: PlaywrightConsoleMessageLike) => void);
      } else if (event === "pageerror") {
        pageErrorListeners.push(listener as (err: Error) => void);
      } else if (event === "requestfailed") {
        requestFailedListeners.push(listener as (req: PlaywrightRequestLike) => void);
      } else if (event === "response") {
        responseListeners.push(listener as (res: PlaywrightResponseLike) => void);
      }
    },
    close: async () => {
      closed = true;
    },
  };

  return {
    page,
    emitConsole: (type, text) => {
      for (const listener of consoleListeners) {
        listener({ type: () => type, text: () => text });
      }
    },
    emitPageError: (err) => {
      for (const listener of pageErrorListeners) {
        listener(err);
      }
    },
    emitRequestFailed: (url, method, errorText) => {
      for (const listener of requestFailedListeners) {
        listener({
          url: () => url,
          method: () => method,
          failure: () => ({ errorText }),
        });
      }
    },
    emitResponse: (url, method, status, statusText = "") => {
      for (const listener of responseListeners) {
        listener({
          url: () => url,
          status: () => status,
          statusText: () => statusText,
          request: () => ({ method: () => method }),
        });
      }
    },
    wasClosed: () => closed,
  };
}

function createMockManager(harness: MockPageHarness): {
  manager: BrowserManager;
  browserClosed: () => boolean;
} {
  let closed = false;
  const context: PlaywrightContextLike = {
    newPage: async () => harness.page,
    close: async () => undefined,
  };
  const browser: PlaywrightBrowserLike = {
    newContext: async () => context,
    close: async () => {
      closed = true;
    },
  };
  return {
    manager: new BrowserManager(async () => browser),
    browserClosed: () => closed,
  };
}

describe("Browser verification tools", () => {
  it("registers browser_open, browser_screenshot, and browser_console_logs", () => {
    const tools = registry.getMap();
    assert.ok(Object.hasOwn(tools, "browser_open"));
    assert.ok(Object.hasOwn(tools, "browser_screenshot"));
    assert.ok(Object.hasOwn(tools, "browser_console_logs"));
  });

  it("allows http/https URLs and rejects file:// or invalid URLs", () => {
    assert.equal(assertAllowedBrowserUrl("http://localhost:3000/app").protocol, "http:");
    assert.equal(assertAllowedBrowserUrl("https://example.com").protocol, "https:");
    assert.throws(() => assertAllowedBrowserUrl("file:///etc/passwd"), /Only http: and https:/);
    assert.throws(() => assertAllowedBrowserUrl("not-a-url"), /Invalid URL/);
  });

  it("opens pages, captures screenshots safely, filters logs, and shuts down cleanly", async () => {
    const harness = createMockPageHarness();
    const { manager, browserClosed } = createMockManager(harness);

    await assert.rejects(() => manager.takeScreenshot(), /Call browser_open first/);

    const openResult = await manager.openPage({ url: "http://localhost:5173/" });
    assert.equal(openResult.url, "http://localhost:5173/");
    assert.equal(openResult.title, "Mock App");
    assert.equal(openResult.status, 200);
    assert.equal(openResult.textSnippet, "Hello World");

    harness.emitConsole("log", "booted");
    harness.emitConsole("warning", "deprecated prop");
    harness.emitConsole("error", "boom");
    harness.emitPageError(new Error("Uncaught TypeError"));
    harness.emitResponse("http://localhost:5173/api/data", "GET", 500, "Internal Server Error");
    harness.emitRequestFailed(
      "http://localhost:5173/api/down",
      "POST",
      "net::ERR_CONNECTION_REFUSED",
    );

    const errLogs = manager.getLogs({ level: "error", includeNetworkErrors: true });
    assert.equal(errLogs.consoleLogs.length, 1);
    assert.equal(errLogs.consoleLogs[0]?.text, "boom");
    assert.equal(errLogs.pageErrors.length, 1);
    assert.equal(errLogs.networkErrors.length, 2);

    const cleared = manager.getLogs({ level: "all", clear: true });
    assert.equal(cleared.consoleLogs.length, 3);
    const afterClear = manager.getLogs();
    assert.equal(afterClear.consoleLogs.length, 0);
    assert.equal(afterClear.pageErrors.length, 0);
    assert.equal(afterClear.networkErrors.length, 0);

    await assert.rejects(
      () => manager.takeScreenshot({ outputPath: "../outside.png" }),
      /escapes project root|outside/i,
    );

    const shotRel = path.join(".codefixer", "screenshots", `test-shot-${Date.now()}.png`);
    try {
      const shot = await manager.takeScreenshot({ outputPath: shotRel, includeBase64: true });
      assert.equal(shot.path, shotRel);
      assert.equal(shot.bytes, Buffer.from("fake-png-bytes").byteLength);
      assert.ok(shot.base64);
    } finally {
      await rm(path.resolve(process.cwd(), shotRel), { force: true });
    }

    await manager.shutdownAll();
    assert.equal(harness.wasClosed(), true);
    assert.equal(browserClosed(), true);
    await manager.shutdownAll();
  });
});
