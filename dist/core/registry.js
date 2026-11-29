export class ToolRegistry {
    tools = new Map();
    register(name, tool) {
        this.tools.set(name, tool);
    }
    unregister(name) {
        return this.tools.delete(name);
    }
    get(name) {
        return this.tools.get(name);
    }
    getNames() {
        return Array.from(this.tools.keys());
    }
    getAll() {
        return Array.from(this.tools.values());
    }
    getMap() {
        return Object.fromEntries(this.tools.entries());
    }
    async execute(nameOrTool, args) {
        const tool = typeof nameOrTool === "string" ? this.get(nameOrTool) : nameOrTool;
        if (!tool) {
            throw new Error(`Tool not found: ${String(nameOrTool)}`);
        }
        if (typeof tool === "function") {
            const toolFn = tool;
            return await toolFn(args ?? {});
        }
        if ("execute" in tool && typeof tool.execute === "function") {
            const rawArgs = typeof args === "string" ? args : JSON.stringify(args ?? {});
            const toolName = "name" in tool && typeof tool.name === "string" ? tool.name : "tool";
            const payload = { id: "text-call", name: toolName, args: rawArgs };
            const out = await tool.execute(payload);
            if (out && typeof out === "object" && "result" in out) {
                const withResult = out;
                if (withResult.error)
                    throw withResult.error;
                return withResult.result;
            }
            return out;
        }
        throw new Error(`Tool has no invokable method.`);
    }
}
export const registry = new ToolRegistry();
