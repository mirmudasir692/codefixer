import { mkdir } from "node:fs/promises";
import path from "node:path";
import { assertInsideProject, errorMessage, truncate } from "../utils/index.js";

const MAX_CONSOLE_LOGS = 200;
const MAX_PAGE_ERRORS = 100;
const MAX_NETWORK_ERRORS = 100;
const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;
const MAX_TEXT_SNIPPET = 4000;

export type BrowserLogLevel = "all" | "error" | "warn" | "log";
export type BrowserWaitUntil = "load" | "domcontentloaded" | "networkidle";

export interface BrowserViewport {
  width: number;
  height: number;
}

export type ConsoleLogEntry = {
  type: string;
  text: string;
  timestamp: string;
};

export type PageErrorEntry = {
  message: string;
  stack: string | null;
  timestamp: string;
};

export type NetworkErrorEntry = {
  url: string;
  method: string;
  status: number | null;
  failure: string;
  timestamp: string;
};

export interface BrowserOpenOptions {
  url: string;
  waitUntil?: BrowserWaitUntil;
  timeoutMs?: number;
  viewport?: BrowserViewport;
}

export interface BrowserOpenResult {
  url: string;
  title: string;
  status: number | null;
  textSnippet: string;
}

export interface BrowserScreenshotOptions {
  outputPath?: string;
  fullPage?: boolean;
  selector?: string;
  includeBase64?: boolean;
}

export interface BrowserScreenshotResult {
  path: string;
  bytes: number;
  base64?: string;
}

export interface BrowserLogsOptions {
  level?: BrowserLogLevel;
  includeNetworkErrors?: boolean;
  clear?: boolean;
  limit?: number;
}

export interface BrowserLogsResult {
  consoleLogs: ConsoleLogEntry[];
  pageErrors: PageErrorEntry[];
  networkErrors: NetworkErrorEntry[];
  truncated: boolean;
}

export interface PlaywrightResponseLike {
  status(): number;
  statusText(): string;
  url(): string;
  request(): { method(): string };
}

export interface PlaywrightRequestLike {
  url(): string;
  method(): string;
  failure(): { errorText: string } | null;
}

export interface PlaywrightConsoleMessageLike {
  type(): string;
  text(): string;
}

export interface PlaywrightLocatorLike {
  screenshot(options?: { path?: string }): Promise<Buffer>;
}

export interface PlaywrightPageLike {
  goto(
    url: string,
    options?: { waitUntil?: BrowserWaitUntil; timeout?: number },
  ): Promise<PlaywrightResponseLike | null>;
  title(): Promise<string>;
  url(): string;
  setViewportSize(viewportSize: BrowserViewport): Promise<void>;
  evaluate<T>(fn: () => T): Promise<T>;
  screenshot(options?: { path?: string; fullPage?: boolean }): Promise<Buffer>;
  locator(selector: string): PlaywrightLocatorLike;
  on(event: "console", listener: (msg: PlaywrightConsoleMessageLike) => void): void;
  on(event: "pageerror", listener: (err: Error) => void): void;
  on(event: "requestfailed", listener: (req: PlaywrightRequestLike) => void): void;
  on(event: "response", listener: (res: PlaywrightResponseLike) => void): void;
  close(): Promise<void>;
}

export interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: { viewport?: BrowserViewport }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

export type BrowserLauncher = () => Promise<PlaywrightBrowserLike>;

function pushBounded<T>(buffer: T[], item: T, max: number): void {
  buffer.push(item);
  if (buffer.length > max) {
    buffer.splice(0, buffer.length - max);
  }
}

function normalizeConsoleLevel(type: string): Exclude<BrowserLogLevel, "all"> {
  const lower = type.toLowerCase();
  if (lower === "error" || lower === "assert") return "error";
  if (lower === "warning" || lower === "warn") return "warn";
  return "log";
}

function matchesLogLevel(entryType: string, level: BrowserLogLevel): boolean {
  switch (level) {
    case "all":
      return true;
    case "error":
    case "warn":
    case "log":
      return normalizeConsoleLevel(entryType) === level;
    default: {
      const _exhaustive: never = level;
      return _exhaustive;
    }
  }
}

export function assertAllowedBrowserUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}". Only http: and https: URLs are allowed.`,
    );
  }

  return parsed;
}

async function defaultBrowserLauncher(): Promise<PlaywrightBrowserLike> {
  try {
    const playwright = await import("playwright");
    return (await playwright.chromium.launch({
      headless: true,
    })) as unknown as PlaywrightBrowserLike;
  } catch (err: unknown) {
    const msg = errorMessage(err);
    if (msg.includes("Executable doesn't exist") || msg.includes("playwright install")) {
      throw new Error(
        `Playwright Chromium browser is not installed. Run "npx playwright install chromium" and retry. (${msg})`,
        { cause: err },
      );
    }
    throw err;
  }
}

export class BrowserManager {
  private readonly launcher: BrowserLauncher;
  private browser: PlaywrightBrowserLike | null = null;
  private context: PlaywrightContextLike | null = null;
  private page: PlaywrightPageLike | null = null;
  private launchPromise: Promise<PlaywrightPageLike> | null = null;

  private readonly consoleLogs: ConsoleLogEntry[] = [];
  private readonly pageErrors: PageErrorEntry[] = [];
  private readonly networkErrors: NetworkErrorEntry[] = [];

  constructor(launcher: BrowserLauncher = defaultBrowserLauncher) {
    this.launcher = launcher;
  }

  private attachPageListeners(page: PlaywrightPageLike): void {
    page.on("console", (msg) => {
      pushBounded(
        this.consoleLogs,
        {
          type: msg.type(),
          text: truncate(msg.text(), 1000),
          timestamp: new Date().toISOString(),
        },
        MAX_CONSOLE_LOGS,
      );
    });

    page.on("pageerror", (err) => {
      pushBounded(
        this.pageErrors,
        {
          message: err.message,
          stack: err.stack ? truncate(err.stack, 1500) : null,
          timestamp: new Date().toISOString(),
        },
        MAX_PAGE_ERRORS,
      );
    });

    page.on("requestfailed", (req) => {
      pushBounded(
        this.networkErrors,
        {
          url: req.url(),
          method: req.method(),
          status: null,
          failure: req.failure()?.errorText ?? "Request failed",
          timestamp: new Date().toISOString(),
        },
        MAX_NETWORK_ERRORS,
      );
    });

    page.on("response", (res) => {
      const status = res.status();
      if (status >= 400) {
        pushBounded(
          this.networkErrors,
          {
            url: res.url(),
            method: res.request().method(),
            status,
            failure: `HTTP ${status} ${res.statusText()}`.trim(),
            timestamp: new Date().toISOString(),
          },
          MAX_NETWORK_ERRORS,
        );
      }
    });
  }

  private async ensurePage(): Promise<PlaywrightPageLike> {
    if (this.page) return this.page;
    if (this.launchPromise) return this.launchPromise;

    this.launchPromise = (async () => {
      const browser = await this.launcher();
      const context = await browser.newContext({ viewport: { ...DEFAULT_VIEWPORT } });
      const page = await context.newPage();
      this.attachPageListeners(page);
      this.browser = browser;
      this.context = context;
      this.page = page;
      return page;
    })();

    try {
      return await this.launchPromise;
    } finally {
      this.launchPromise = null;
    }
  }

  public async openPage(options: BrowserOpenOptions): Promise<BrowserOpenResult> {
    const parsed = assertAllowedBrowserUrl(options.url);
    const page = await this.ensurePage();

    if (options.viewport) {
      await page.setViewportSize(options.viewport);
    }

    const response = await page.goto(parsed.toString(), {
      waitUntil: options.waitUntil ?? "load",
      timeout: options.timeoutMs ?? 15_000,
    });

    const [title, bodyText] = await Promise.all([
      page.title(),
      page.evaluate(() => (document.body ? document.body.innerText : "")),
    ]);

    return {
      url: page.url(),
      title,
      status: response ? response.status() : null,
      textSnippet: truncate(bodyText.trim(), MAX_TEXT_SNIPPET),
    };
  }

  public async takeScreenshot(
    options: BrowserScreenshotOptions = {},
  ): Promise<BrowserScreenshotResult> {
    if (!this.page) {
      throw new Error("No active browser page. Call browser_open first.");
    }

    const defaultRelPath = path.join(".codefixer", "screenshots", `shot-${Date.now()}.png`);
    const targetRelPath = options.outputPath ?? defaultRelPath;
    const absPath = assertInsideProject(targetRelPath);

    await mkdir(path.dirname(absPath), { recursive: true });

    let buffer: Buffer;
    if (options.selector) {
      buffer = await this.page.locator(options.selector).screenshot({ path: absPath });
    } else {
      buffer = await this.page.screenshot({
        path: absPath,
        fullPage: options.fullPage ?? false,
      });
    }

    const relativeOut = path.relative(process.cwd(), absPath) || targetRelPath;
    return {
      path: relativeOut,
      bytes: buffer.byteLength,
      ...(options.includeBase64 ? { base64: buffer.toString("base64") } : {}),
    };
  }

  public getLogs(options: BrowserLogsOptions = {}): BrowserLogsResult {
    const level: BrowserLogLevel = options.level ?? "all";
    const includeNetworkErrors = options.includeNetworkErrors ?? true;
    const limit = Math.max(1, options.limit ?? 50);

    const filteredConsole = this.consoleLogs.filter((entry) => matchesLogLevel(entry.type, level));
    const consoleSlice = filteredConsole.slice(-limit);
    const pageErrorSlice = this.pageErrors.slice(-limit);
    const networkSlice = includeNetworkErrors ? this.networkErrors.slice(-limit) : [];

    const truncated =
      filteredConsole.length > limit ||
      this.pageErrors.length > limit ||
      (includeNetworkErrors && this.networkErrors.length > limit);

    if (options.clear) {
      this.consoleLogs.length = 0;
      this.pageErrors.length = 0;
      this.networkErrors.length = 0;
    }

    return {
      consoleLogs: consoleSlice,
      pageErrors: pageErrorSlice,
      networkErrors: networkSlice,
      truncated,
    };
  }

  public async shutdownAll(): Promise<void> {
    const page = this.page;
    const context = this.context;
    const browser = this.browser;

    this.page = null;
    this.context = null;
    this.browser = null;

    await Promise.allSettled([
      page ? page.close() : Promise.resolve(),
      context ? context.close() : Promise.resolve(),
      browser ? browser.close() : Promise.resolve(),
    ]);
  }
}

export const browserManager = new BrowserManager();
