import vm from "node:vm";
import { format } from "node:util";
import { isResolvedProviderArray, withTimeout } from "../utils/index.js";
export class LocalVmExecutor {
    timeoutMs;
    maxLogs;
    constructor(options = {}) {
        this.timeoutMs = options.timeoutMs ?? 30_000;
        this.maxLogs = options.maxLogs ?? 200;
    }
    async execute(code, providersOrFns) {
        const logs = [];
        const pushLog = (level, args) => {
            if (logs.length >= this.maxLogs)
                return;
            const line = args.map((a) => (typeof a === "string" ? a : format(a))).join(" ");
            logs.push(level ? `[${level}] ${line}` : line);
        };
        const sandbox = {
            console: Object.freeze({
                log: (...args) => pushLog("", args),
                info: (...args) => pushLog("info", args),
                warn: (...args) => pushLog("warn", args),
                error: (...args) => pushLog("error", args),
                debug: (...args) => pushLog("debug", args),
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
        }
        else {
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
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return { result: undefined, error: message, logs };
        }
    }
}
