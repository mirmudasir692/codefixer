import { llm } from "mirascope";
import { z } from "zod";
import { browserManager } from "../browser/index.js";
import { errorMessage } from "../utils/index.js";

export const browserOpenTool = llm.defineTool({
  name: "browser_open",
  description:
    "Open a URL in a headless Chromium browser (via Playwright), wait for rendering, and return the page title, HTTP status, and visible text snippet.",
  validator: z.object({
    url: z.string().url().describe("HTTP or HTTPS URL to open"),
    waitUntil: z
      .enum(["load", "domcontentloaded", "networkidle"])
      .default("load")
      .describe("Navigation wait condition"),
    timeoutMs: z.number().int().positive().default(15_000).describe("Navigation timeout in ms"),
    viewport: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .optional()
      .describe("Optional viewport dimensions (defaults to 1280x720)"),
  }),
  tool: async ({ url, waitUntil, timeoutMs, viewport }) => {
    try {
      const result = await browserManager.openPage({
        url,
        waitUntil,
        timeoutMs,
        ...(viewport ? { viewport } : {}),
      });
      return {
        ok: true,
        ...result,
        error: null,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        url,
        title: "",
        status: null,
        textSnippet: "",
        error: errorMessage(err),
      };
    }
  },
});

export const browserScreenshotTool = llm.defineTool({
  name: "browser_screenshot",
  description:
    "Capture a PNG screenshot of the currently open browser page (or a CSS selector) and save it inside the project (defaults to .codefixer/screenshots/).",
  validator: z.object({
    path: z
      .string()
      .optional()
      .describe("Optional relative output path (defaults to .codefixer/screenshots/shot-<ts>.png)"),
    fullPage: z.boolean().default(false).describe("Capture full scrollable page"),
    selector: z.string().optional().describe("Optional CSS selector to screenshot a specific node"),
    includeBase64: z
      .boolean()
      .default(false)
      .describe("Include base64-encoded PNG data (off by default to save context tokens)"),
  }),
  tool: async ({ path: outputPath, fullPage, selector, includeBase64 }) => {
    try {
      const result = await browserManager.takeScreenshot({
        ...(outputPath ? { outputPath } : {}),
        fullPage,
        ...(selector ? { selector } : {}),
        includeBase64,
      });
      return {
        ok: true,
        ...result,
        error: null,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        path: outputPath ?? null,
        bytes: 0,
        error: errorMessage(err),
      };
    }
  },
});

export const browserConsoleLogsTool = llm.defineTool({
  name: "browser_console_logs",
  description:
    "Inspect buffered browser console logs, uncaught page errors, and failed network requests (>=400 or aborted) from the active browser session.",
  validator: z.object({
    level: z
      .enum(["all", "error", "warn", "log"])
      .default("all")
      .describe("Filter console entries by severity"),
    includeNetworkErrors: z
      .boolean()
      .default(true)
      .describe("Include failed network requests and HTTP >= 400 responses"),
    clear: z.boolean().default(false).describe("Clear buffered logs after reading"),
    limit: z.number().int().positive().default(50).describe("Maximum entries per category"),
  }),
  tool: async ({ level, includeNetworkErrors, clear, limit }) => {
    try {
      const result = browserManager.getLogs({
        level,
        includeNetworkErrors,
        clear,
        limit,
      });
      return {
        ok: true,
        ...result,
        error: null,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        consoleLogs: [],
        pageErrors: [],
        networkErrors: [],
        truncated: false,
        error: errorMessage(err),
      };
    }
  },
});
