import vm from "node:vm";
import { format } from "node:util";
import type { ExecuteResult, Executor, ResolvedProvider } from "@cloudflare/codemode/browser";
import type { LocalVmExecutorOptions } from "../types/index.js";
import { isResolvedProviderArray, withTimeout } from "../utils/index.js";

export class LocalVmExecutor implements Executor {
  private readonly timeoutMs: number;
  private readonly maxLogs: number;

  constructor(options: LocalVmExecutorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxLogs = options.maxLogs ?? 200;
  }

  public async execute(
    code: string,
    providersOrFns: ResolvedProvider[] | Record<string, (...args: unknown[]) => Promise<unknown>>,
  ): Promise<ExecuteResult> {
    const logs: string[] = [];
    const pushLog = (level: string, args: unknown[]): void => {
      if (logs.length >= this.maxLogs) return;
      const line = args.map((a) => (typeof a === "string" ? a : format(a))).join(" ");
      logs.push(level ? `[${level}] ${line}` : line);
    };

    const sandbox: Record<string, unknown> = {
      console: Object.freeze({
        log: (...args: unknown[]) => pushLog("", args),
        info: (...args: unknown[]) => pushLog("info", args),
        warn: (...args: unknown[]) => pushLog("warn", args),
        error: (...args: unknown[]) => pushLog("error", args),
        debug: (...args: unknown[]) => pushLog("debug", args),
      }),
      JSON,
      Math,
      Date,
      Array,
      Object,
      Map,
      Set,
      RegExp,
      Promise,
      Error,
      TypeError,
      RangeError,
      Number,
      String,
      Boolean,
      parseInt,
      parseFloat,
      isNaN,
      isFinite,
      encodeURIComponent,
      decodeURIComponent,
      setTimeout,
      clearTimeout,
    };

    if (isResolvedProviderArray(providersOrFns)) {
      for (const provider of providersOrFns) {
        sandbox[provider.name] = Object.freeze({ ...provider.fns });
      }
    } else {
      sandbox.codemode = Object.freeze({ ...providersOrFns });
    }

    const context = vm.createContext(sandbox, {
      name: "codefixer-codemode-sandbox",
      codeGeneration: {
        strings: false,
        wasm: false,
      },
    });

    try {
      const wrapped = `(${code})()`;
      const maybePromise = vm.runInContext(wrapped, context, {
        timeout: this.timeoutMs,
        displayErrors: true,
      });

      const rawResult = await withTimeout(Promise.resolve(maybePromise), this.timeoutMs);
      const result = rawResult === undefined ? undefined : JSON.parse(JSON.stringify(rawResult));
      return { result, logs };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { result: undefined, error: message, logs };
    }
  }
}
