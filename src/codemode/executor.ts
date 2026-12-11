import vm from "node:vm";
import { format } from "node:util";
import type { ExecuteResult, Executor, ResolvedProvider } from "@cloudflare/codemode/browser";
import type { LocalVmExecutorOptions } from "../types/index.js";
import { isResolvedProviderArray, withTimeout } from "../utils/index.js";

type HostFunction = (...args: unknown[]) => unknown;

/**
 * Helpers are injected as host functions, but the wrappers that sandbox code
 * actually touches are created *inside* the VM realm. This matters: a host
 * function's `.constructor` is the host `Function`, and
 * `codeGeneration: { strings: false }` only disables the context's own `eval`
 * / `Function`. Exposing a host function directly lets sandbox code compile
 * and run arbitrary code in the host realm (e.g. `console.log.constructor(
 * "return process")()`).
 *
 * The bootstrap function receives host capabilities as arguments and returns a
 * factory that wraps tool functions. Only the factory (which closes over no
 * host values) is returned, so the host capabilities stay unreachable from
 * the sandbox global object.
 */
const BOOTSTRAP_SOURCE = `((hostLog, hostSetTimeout, hostClearTimeout) => {
  const makeLog = (level) => (...args) => hostLog(level, args);

  Object.defineProperty(globalThis, "console", {
    value: Object.freeze({
      log: makeLog(""),
      info: makeLog("info"),
      warn: makeLog("warn"),
      error: makeLog("error"),
      debug: makeLog("debug"),
    }),
    writable: false,
    configurable: false,
  });
  Object.defineProperty(globalThis, "setTimeout", {
    value: (...args) => hostSetTimeout(...args),
    writable: false,
    configurable: false,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    value: (...args) => hostClearTimeout(...args),
    writable: false,
    configurable: false,
  });

  return (entries) => {
    const wrapped = Object.create(null);
    for (const [name, fn] of entries) {
      wrapped[name] = (...args) => fn(...args);
    }
    return Object.freeze(wrapped);
  };
})`;

type WrapTools = (
  entries: Array<[string, HostFunction]>,
) => Record<string, (...args: unknown[]) => unknown>;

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

    // A null prototype keeps host Object.prototype off the VM global's chain.
    const sandbox: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const context = vm.createContext(sandbox, {
      name: "codefixer-codemode-sandbox",
      codeGeneration: {
        strings: false,
        wasm: false,
      },
    });

    const bootstrap = vm.runInContext(BOOTSTRAP_SOURCE, context, {
      displayErrors: true,
    }) as (...args: unknown[]) => WrapTools;
    const wrapTools = bootstrap(
      pushLog as unknown as HostFunction,
      setTimeout as unknown as HostFunction,
      clearTimeout as unknown as HostFunction,
    );

    const expose = (name: string, fns: Record<string, unknown>): void => {
      const entries = Object.entries(fns).filter(
        (entry): entry is [string, HostFunction] => typeof entry[1] === "function",
      );
      Object.defineProperty(sandbox, name, {
        value: wrapTools(entries),
        writable: false,
        configurable: false,
        enumerable: true,
      });
    };

    if (isResolvedProviderArray(providersOrFns)) {
      for (const provider of providersOrFns) {
        expose(provider.name, provider.fns as Record<string, unknown>);
      }
    } else {
      expose("codemode", providersOrFns as Record<string, unknown>);
    }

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
