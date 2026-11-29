import * as readline from "node:readline/promises";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { MODEL_ID, codeAgent, setModel, activateConfiguredModel, getActiveConfiguredModel, getActiveConfiguredModelName, initActiveModel, initMcpInBackground, rebuildCodeAgent, } from "./agent.js";
import { loadConfiguredModels, saveConfiguredModel, getConfiguredModel, normalizeModelUrl, getProviderLabel, } from "./core/models.js";
import { runTurn } from "./loop.js";
import { resetSession } from "./session.js";
import { historyManager } from "./core/history.js";
import { memoryStore } from "./core/memory.js";
import { markProjectContextDirty } from "./core/projectContext.js";
import { sessionStore } from "./core/sessionStore.js";
import { logger, usePromptInterface, promptInput, getVersion } from "./utils/index.js";
import { Tui, setActiveTui, getActiveTui } from "./ui/tui.js";
import { lspManager } from "./lsp/index.js";
import { mcpManager } from "./mcp/index.js";
import { registerDirectMcpTools } from "./tools/mcp.js";
import { registry } from "./core/registry.js";
const MAX_HISTORY_CHARS = 8000;
function newState(resumeSessionId) {
    if (resumeSessionId) {
        const existing = sessionStore.getSession(resumeSessionId);
        if (existing) {
            return {
                sessionId: existing.id,
                messageIndex: sessionStore.getLastMessageIndex(existing.id),
            };
        }
        logger.warn(`\nSession "${resumeSessionId}" not found. Starting a new session.\n`);
    }
    const modelName = getActiveConfiguredModel()?.name ?? MODEL_ID ?? undefined;
    const created = sessionStore.createSession({ model: modelName });
    return { sessionId: created.id, messageIndex: 0 };
}
async function handleInput(trimmed, state, onBusy) {
    if (trimmed === "/exit" ||
        trimmed === "/quit" ||
        trimmed.toLowerCase() === "exit" ||
        trimmed.toLowerCase() === "quit") {
        return true;
    }
    if (!trimmed)
        return false;
    if (trimmed === "/clear") {
        const tui = getActiveTui();
        if (tui?.isActive) {
            tui.clear();
        }
        else {
            console.clear();
        }
        return false;
    }
    if (trimmed === "/help") {
        logger.info("\nAvailable Commands:");
        logger.info("  /model [name]        View current model or switch (e.g. /model qwen2.5:7b)");
        logger.info("  /models [name]       List and choose configured models");
        logger.info("  /configure-model     Add and configure a new model (URL, API key, name)");
        logger.info("  /messages            List your messages with their change counts");
        logger.info("  /sessions            List saved SQLite sessions");
        logger.info("  /session <cmd>       new [title] | load <id> | rename <title> | rm <id>");
        logger.info("  /history             Show recent checkpoints");
        logger.info("  /undo                Revert the most recent change");
        logger.info("  /revert <n>          Revert all changes made from message n onward");
        logger.info("  /revert <id>         Revert to a specific checkpoint ID");
        logger.info("  /revert file <path>  Revert a specific file to its previous state");
        logger.info("  /memory              List, add, remove, or clear project memory");
        logger.info("  /mcp                 List MCP servers, tools, or reconnect/disable servers");
        logger.info("  exit / quit          Exit the REPL\n");
        return false;
    }
    if (trimmed === "/configure-model" || trimmed.startsWith("/configure-model ")) {
        logger.info("\n--- Configure Model ---");
        const rawUrl = await promptInput("Model URL (e.g. http://localhost:11434/v1 or https://api.openai.com/v1): ");
        if (!rawUrl) {
            logger.warn("Model URL cannot be empty. Aborted.\n");
            return false;
        }
        const url = normalizeModelUrl(rawUrl);
        const apiKey = await promptInput("API Key (leave blank if not required): ");
        const name = await promptInput("Model Name (e.g. qwen2.5:7b, gpt-4o): ");
        if (!name) {
            logger.warn("Model name cannot be empty. Aborted.\n");
            return false;
        }
        const model = {
            name,
            url,
            apiKey: apiKey || undefined,
            createdAt: Date.now(),
        };
        await saveConfiguredModel(model);
        logger.info(`\n✓ Model "${model.name}" configured and saved successfully!`);
        logger.info(`Choose it anytime using /models or /models ${model.name}\n`);
        return false;
    }
    if (trimmed === "/models" || trimmed.startsWith("/models ")) {
        const arg = trimmed.slice(7).trim();
        const models = await loadConfiguredModels();
        if (models.length === 0) {
            logger.info("\nNo configured models found.");
            logger.info("Use /configure-model to add a model.\n");
            return false;
        }
        if (arg) {
            if (/^\d+$/.test(arg)) {
                const idx = parseInt(arg, 10) - 1;
                if (idx >= 0 && idx < models.length) {
                    activateConfiguredModel(models[idx]);
                    return false;
                }
                logger.warn(`Invalid model index "${arg}". Choose 1 to ${models.length}.\n`);
                return false;
            }
            const match = models.find((m) => m.name.toLowerCase() === arg.toLowerCase());
            if (match) {
                activateConfiguredModel(match);
                return false;
            }
            logger.warn(`Model "${arg}" not found in configured models.\n`);
            return false;
        }
        logger.info("\nConfigured Models:");
        const currentActive = getActiveConfiguredModelName() ?? MODEL_ID;
        models.forEach((m, idx) => {
            const isActive = m.name.toLowerCase() === currentActive.toLowerCase() ||
                MODEL_ID.endsWith(`/${m.name}`) ||
                MODEL_ID === m.name;
            const marker = isActive ? " [active]" : "";
            logger.info(`  ${idx + 1}. ${m.name} (${m.url})${marker}`);
        });
        logger.info("");
        const choice = await promptInput(`Select a model (1-${models.length} or name, or press Enter to cancel): `, `1-${models.length} or model name`);
        if (!choice) {
            return false;
        }
        if (/^\d+$/.test(choice)) {
            const idx = parseInt(choice, 10) - 1;
            if (idx >= 0 && idx < models.length) {
                activateConfiguredModel(models[idx]);
                return false;
            }
            logger.warn(`Invalid selection: ${choice}.\n`);
            return false;
        }
        const match = models.find((m) => m.name.toLowerCase() === choice.toLowerCase());
        if (match) {
            activateConfiguredModel(match);
            return false;
        }
        logger.warn(`Model "${choice}" not found.\n`);
        return false;
    }
    if (trimmed === "/model" || trimmed.startsWith("/model ")) {
        const target = trimmed.slice(6).trim();
        if (!target) {
            const activeConf = getActiveConfiguredModel();
            const currentName = activeConf ? `${activeConf.name} (${activeConf.url})` : MODEL_ID;
            logger.info(`\nActive Model: ${currentName}`);
            logger.info("To switch, run: /model <name> or use /models to view/choose configured models\n");
        }
        else {
            const configured = await getConfiguredModel(target);
            if (configured) {
                activateConfiguredModel(configured);
            }
            else {
                const updated = setModel(target);
                const tui = getActiveTui();
                if (tui?.isActive) {
                    tui.setStatus(getStatus());
                }
                logger.info(`\n✓ Switched model to ${updated}\n`);
            }
        }
        return false;
    }
    if (trimmed === "/memory" || trimmed.startsWith("/memory ")) {
        const rest = trimmed.slice("/memory".length).trim();
        if (!rest) {
            const entries = await memoryStore.list();
            if (entries.length === 0) {
                logger.info("\nNo project memory saved yet.\n");
            }
            else {
                logger.info("\nProject Memory:");
                for (const e of entries) {
                    logger.info(`  • [${e.id}] (${e.category}) ${e.text}`);
                }
                logger.info("");
            }
            return false;
        }
        if (rest === "clear") {
            await memoryStore.clear();
            markProjectContextDirty();
            logger.info("\n✓ Cleared project memory.\n");
            return false;
        }
        if (rest.startsWith("rm ")) {
            const id = rest.slice(3).trim();
            if (!id) {
                logger.warn("\nUsage: /memory rm <id>\n");
                return false;
            }
            const removed = await memoryStore.remove(id);
            if (removed) {
                markProjectContextDirty();
                logger.info(`\n✓ Removed memory entry ${id}.\n`);
            }
            else {
                logger.warn(`\nMemory entry "${id}" not found.\n`);
            }
            return false;
        }
        if (rest.startsWith("add ")) {
            const parts = rest.slice(4).trim().split(/\s+/);
            const maybeCat = parts[0]?.toLowerCase();
            const validCats = new Set(["conventions", "commands", "preferences", "facts"]);
            let category = "facts";
            let text = rest.slice(4).trim();
            if (maybeCat && validCats.has(maybeCat) && parts.length > 1) {
                category = maybeCat;
                text = parts.slice(1).join(" ");
            }
            try {
                const id = await memoryStore.add(category, text);
                markProjectContextDirty();
                logger.info(`\n✓ Saved memory [${id}] (${category}): ${text}\n`);
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                logger.warn(`\nFailed to save memory: ${msg}\n`);
            }
            return false;
        }
        logger.warn("\nUsage: /memory | /memory add [category] <text> | /memory rm <id> | /memory clear\n");
        return false;
    }
    if (trimmed === "/sessions") {
        const sessions = sessionStore.listSessions(20);
        if (sessions.length === 0) {
            logger.info("\nNo saved sessions yet.\n");
            return false;
        }
        logger.info("\nSessions:");
        for (const s of sessions) {
            const active = s.id === state.sessionId ? "* " : "  ";
            const title = s.title ?? "(untitled)";
            logger.info(`${active}[${s.id}] ${title} (${s.messageCount} msgs, ${s.updatedAt})`);
        }
        logger.info("");
        return false;
    }
    if (trimmed === "/session" || trimmed.startsWith("/session ")) {
        const rest = trimmed.slice("/session".length).trim();
        if (!rest) {
            const current = sessionStore.getSession(state.sessionId);
            logger.info(`\nActive session: [${state.sessionId}] ${current?.title ?? "(untitled)"}\n` +
                "Usage: /session new [title] | /session load <id> | /session rename <title> | /session rm <id>\n");
            return false;
        }
        if (rest === "new" || rest.startsWith("new ")) {
            const title = rest.slice(3).trim() || undefined;
            const modelName = getActiveConfiguredModel()?.name ?? MODEL_ID ?? undefined;
            const created = sessionStore.createSession({ title, model: modelName });
            state.sessionId = created.id;
            state.messageIndex = 0;
            logger.info(`\n✓ Started new session [${created.id}]${title ? `: ${title}` : ""}\n`);
            return false;
        }
        if (rest.startsWith("load ")) {
            const targetId = rest.slice(5).trim();
            const target = targetId ? sessionStore.getSession(targetId) : null;
            if (!target) {
                logger.warn(`\nSession "${targetId}" not found.\n`);
                return false;
            }
            state.sessionId = target.id;
            state.messageIndex = sessionStore.getLastMessageIndex(target.id);
            logger.info(`\n✓ Loaded session [${target.id}]${target.title ? `: ${target.title}` : ""} (${state.messageIndex} msgs)\n`);
            return false;
        }
        if (rest.startsWith("rename ")) {
            const title = rest.slice(7).trim();
            if (!title) {
                logger.warn("\nUsage: /session rename <title>\n");
                return false;
            }
            sessionStore.renameSession(state.sessionId, title);
            logger.info(`\n✓ Renamed session [${state.sessionId}] to "${title}"\n`);
            return false;
        }
        if (rest.startsWith("rm ")) {
            const targetId = rest.slice(3).trim();
            const target = targetId ? sessionStore.getSession(targetId) : null;
            if (!target) {
                logger.warn(`\nSession "${targetId}" not found.\n`);
                return false;
            }
            if (target.id === state.sessionId) {
                logger.warn("\nCannot delete the currently active session. Switch with /session new first.\n");
                return false;
            }
            sessionStore.deleteSession(target.id);
            logger.info(`\n✓ Deleted session [${target.id}]\n`);
            return false;
        }
        logger.warn("\nUsage: /session new [title] | /session load <id> | /session rename <title> | /session rm <id>\n");
        return false;
    }
    if (trimmed === "/messages") {
        const checkpoints = await historyManager.getCheckpoints();
        const entries = sessionStore.getEntries(state.sessionId);
        const known = new Map();
        for (const entry of entries) {
            if (entry.role === "user") {
                known.set(entry.messageIndex, entry.content);
            }
        }
        for (const cp of checkpoints) {
            if (cp.messageId === undefined)
                continue;
            if (!known.get(cp.messageId)) {
                known.set(cp.messageId, cp.messageText ?? "(earlier session)");
            }
        }
        if (known.size === 0) {
            logger.info("\nNo messages yet.\n");
        }
        else {
            logger.info("\nMessages:");
            const sorted = [...known.entries()].sort((a, b) => a[0] - b[0]);
            for (const [index, text] of sorted) {
                const count = checkpoints.filter((c) => c.messageId === index).length;
                const changeLabel = count === 0 ? "no changes" : `${count} change${count === 1 ? "" : "s"}`;
                logger.info(`  ${index}. ${text}  (${changeLabel})`);
            }
            logger.info("");
        }
        return false;
    }
    if (trimmed === "/history") {
        const checkpoints = await historyManager.listCheckpoints(10);
        if (checkpoints.length === 0) {
            logger.info("\nNo checkpoints recorded yet.\n");
        }
        else {
            logger.info("\nRecent Checkpoints:");
            for (const cp of checkpoints) {
                const fileList = cp.files
                    .map((f) => `${f.state === "created" ? "+" : f.state === "deleted" ? "-" : "~"} ${f.path}`)
                    .join(", ");
                logger.info(`  • [${cp.id}] ${new Date(cp.timestamp).toLocaleTimeString()} - ${cp.description} (${fileList})`);
            }
            logger.info("");
        }
        return false;
    }
    if (trimmed === "/undo") {
        const result = await historyManager.revertLast();
        if (result.ok) {
            const files = result.filesReverted.join(", ");
            logger.info(`\n✓ Reverted change [${result.checkpointId}]: ${files}\n`);
            sessionStore.appendEntry(state.sessionId, {
                messageIndex: state.messageIndex,
                role: "system",
                content: `(user undid the last change: ${files})`,
            });
        }
        else {
            logger.warn(result.error ?? "Failed to revert.");
        }
        return false;
    }
    if (trimmed === "/revert") {
        logger.info("\nUsage:");
        logger.info("  /revert <n>          Revert all changes made from message n onward");
        logger.info("  /revert <id>         Revert to a checkpoint ID");
        logger.info("  /revert file <path>  Revert a specific file");
        logger.info("  /messages            List messages and their changes\n");
        return false;
    }
    if (trimmed.startsWith("/revert ")) {
        const arg = trimmed.slice(8).trim();
        if (arg.startsWith("file ")) {
            const filePath = arg.slice(5).trim();
            const result = await historyManager.revertFile(filePath);
            if (result.ok) {
                logger.info(`\n✓ Reverted ${filePath} to previous version.\n`);
                sessionStore.appendEntry(state.sessionId, {
                    messageIndex: state.messageIndex,
                    role: "system",
                    content: `(user reverted ${filePath} to its previous version)`,
                });
            }
            else {
                logger.warn(result.error ?? `Failed to revert ${filePath}.`);
            }
        }
        else if (/^\d+$/.test(arg)) {
            const targetMessage = Number(arg);
            const result = await historyManager.revertToMessage(targetMessage);
            if (result.ok) {
                const files = result.filesReverted.length
                    ? result.filesReverted.join(", ")
                    : "(no files changed)";
                logger.info(`\n✓ Reverted all changes from message ${targetMessage} onward: ${files}\n`);
                sessionStore.appendEntry(state.sessionId, {
                    messageIndex: state.messageIndex,
                    role: "system",
                    content: `(user reverted all file changes made from message ${targetMessage} onward)`,
                });
            }
            else {
                logger.warn(result.error ?? `Failed to revert message ${targetMessage}.`);
            }
        }
        else {
            const result = await historyManager.revertToCheckpoint(arg);
            if (result.ok) {
                logger.info(`\n✓ Reverted to checkpoint [${arg}]: ${result.filesReverted.join(", ")}\n`);
                sessionStore.appendEntry(state.sessionId, {
                    messageIndex: state.messageIndex,
                    role: "system",
                    content: `(user reverted to checkpoint ${arg}: ${result.filesReverted.join(", ")})`,
                });
            }
            else {
                logger.warn(result.error ?? `Failed to revert to ${arg}.`);
            }
        }
        return false;
    }
    if (trimmed === "/mcp" || trimmed.startsWith("/mcp ")) {
        await mcpManager.whenReady();
        const rest = trimmed.slice("/mcp".length).trim();
        const [subcommand, ...args] = rest ? rest.split(/\s+/) : [];
        if (!subcommand) {
            const statuses = mcpManager.getStatuses();
            if (statuses.length === 0) {
                logger.info("\nNo MCP servers configured. Add servers to ~/.codefixer/mcp.json or .codefixer/mcp.json.\n");
                return false;
            }
            logger.info("\nMCP Servers:");
            for (const s of statuses) {
                const errSuffix = s.error ? ` — ${s.error}` : "";
                logger.info(`  ${s.name} [${s.transport}, ${s.source}, ${s.connect}, ${s.expose}] ${s.state} (${s.toolCount} tools)${errSuffix}`);
            }
            logger.info("");
            return false;
        }
        if (subcommand === "tools") {
            const serverName = args[0];
            if (serverName) {
                const inspected = await mcpManager.inspectServer(serverName);
                if (!inspected.ok) {
                    logger.warn(`\n${inspected.error ?? `Failed to inspect "${serverName}".`}\n`);
                    return false;
                }
                if (inspected.tools.length === 0) {
                    logger.info(`\nNo tools found for MCP server "${serverName}".\n`);
                    return false;
                }
                logger.info(`\nMCP Tools (${serverName}):`);
                for (const t of inspected.tools) {
                    const desc = t.description.split(/\r?\n/)[0] ?? "";
                    logger.info(`  ${t.server}.${t.name}${desc ? ` — ${desc}` : ""}`);
                }
                logger.info("");
                return false;
            }
            const tools = mcpManager.listTools();
            if (tools.length === 0) {
                logger.info("\nNo MCP servers are currently connected. Run /mcp tools <server> to connect and inspect one.\n");
                return false;
            }
            logger.info("\nConnected MCP Tools:");
            for (const t of tools) {
                const desc = t.description.split(/\r?\n/)[0] ?? "";
                logger.info(`  ${t.server}.${t.name}${desc ? ` — ${desc}` : ""}`);
            }
            logger.info("");
            return false;
        }
        if (subcommand === "reconnect" && args[0]) {
            try {
                const status = await mcpManager.reconnect(args[0]);
                registerDirectMcpTools(registry, mcpManager);
                rebuildCodeAgent();
                logger.info(`\nMCP "${status.name}": ${status.state} (${status.toolCount} tools)${status.error ? ` — ${status.error}` : ""}\n`);
            }
            catch (err) {
                logger.warn(`\n${err instanceof Error ? err.message : String(err)}\n`);
            }
            return false;
        }
        if (subcommand === "disable" && args[0]) {
            try {
                const status = await mcpManager.disable(args[0]);
                registerDirectMcpTools(registry, mcpManager);
                rebuildCodeAgent();
                logger.info(`\nMCP "${status.name}": ${status.state}\n`);
            }
            catch (err) {
                logger.warn(`\n${err instanceof Error ? err.message : String(err)}\n`);
            }
            return false;
        }
        logger.info("\nUsage: /mcp | /mcp tools [server] | /mcp reconnect <server> | /mcp disable <server>\n");
        return false;
    }
    if (!codeAgent && !getActiveConfiguredModel() && !MODEL_ID) {
        logger.warn("\n⚠ No model configured. Please run /configure-model to add an LLM provider and model.\n");
        return false;
    }
    state.messageIndex++;
    historyManager.beginMessage(state.messageIndex, trimmed);
    const history = sessionStore.getHistoryText(state.sessionId, MAX_HISTORY_CHARS);
    onBusy?.(true);
    try {
        const { text, toolRounds } = await runTurn(trimmed, history);
        if (text) {
            logger.info("\n" + text + "\n");
        }
        else if (toolRounds > 0) {
            logger.info("\n✓ Done.\n");
        }
        sessionStore.appendEntry(state.sessionId, {
            messageIndex: state.messageIndex,
            role: "user",
            content: trimmed,
        });
        sessionStore.appendEntry(state.sessionId, {
            messageIndex: state.messageIndex,
            role: "assistant",
            content: text,
            toolRounds,
        });
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(msg);
    }
    finally {
        onBusy?.(false);
    }
    return false;
}
function getStatus() {
    let branch = "";
    try {
        branch = execSync("git rev-parse --abbrev-ref HEAD", {
            stdio: ["ignore", "pipe", "ignore"],
        })
            .toString()
            .trim();
    }
    catch { }
    const home = homedir();
    const cwd = process.cwd();
    const shortCwd = cwd.startsWith(home) ? "~" + cwd.slice(home.length) : cwd;
    const activeConf = getActiveConfiguredModel();
    if (activeConf) {
        return {
            mode: "Build",
            model: activeConf.name,
            provider: getProviderLabel(activeConf.url),
            cwd: shortCwd,
            branch,
        };
    }
    let model = MODEL_ID || "(none)";
    let provider = "";
    if (model !== "(none)") {
        const slash = model.indexOf("/");
        if (slash !== -1) {
            const prefix = model.slice(0, slash).toLowerCase();
            model = model.slice(slash + 1);
            if (prefix.startsWith("ollama"))
                provider = "Ollama";
            else if (prefix.includes("anthropic"))
                provider = "Anthropic";
            else if (prefix.includes("openai"))
                provider = "OpenAI";
            else if (prefix.includes("google"))
                provider = "Google";
            else
                provider = prefix;
        }
    }
    return { mode: "Build", model, provider, cwd: shortCwd, branch };
}
async function startTuiRepl(resumeSessionId) {
    const tui = new Tui();
    setActiveTui(tui);
    let exiting = false;
    const exit = () => {
        if (exiting)
            return;
        exiting = true;
        tui.destroy();
        setActiveTui(null);
        void Promise.allSettled([lspManager.shutdownAll(), mcpManager.shutdownAll()]).finally(() => process.exit(0));
    };
    tui.onExit = exit;
    process.on("SIGINT", exit);
    tui.start(getStatus(), getVersion());
    if (!MODEL_ID && !getActiveConfiguredModel()) {
        tui.print("⚠ No model configured. Run /configure-model to add an LLM provider and model.");
    }
    const state = newState(resumeSessionId);
    try {
        while (!exiting) {
            const input = await tui.prompt("Ask Codefixer anything…");
            if (exiting)
                break;
            const trimmed = input.trim();
            if (await handleInput(trimmed, state, (busy) => tui.setBusy(busy)))
                break;
        }
    }
    finally {
        tui.destroy();
        setActiveTui(null);
        process.off("SIGINT", exit);
        sessionStore.close();
        await Promise.allSettled([lspManager.shutdownAll(), mcpManager.shutdownAll()]);
    }
}
async function startPlainRepl(resumeSessionId) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    });
    usePromptInterface(rl);
    const onSigint = () => {
        logger.info("\nExiting.");
        rl.close();
        void Promise.allSettled([lspManager.shutdownAll(), mcpManager.shutdownAll()]).finally(() => process.exit(0));
    };
    process.on("SIGINT", onSigint);
    if (!MODEL_ID && !getActiveConfiguredModel()) {
        logger.warn("No model configured. Run /configure-model to add an LLM provider and model.\n");
    }
    else {
        const activeConf = getActiveConfiguredModel();
        const modelLabel = activeConf ? `${activeConf.name} (${activeConf.url})` : MODEL_ID;
        logger.info(`Codefixer (${modelLabel}) — type 'exit' to quit.`);
    }
    logger.info(`Commands: /models, /configure-model, /messages, /history, /undo, /revert <n>, /help\n`);
    const state = newState(resumeSessionId);
    const closed = new Promise((resolve) => rl.once("close", () => resolve(null)));
    try {
        while (true) {
            let input;
            try {
                input = await Promise.race([rl.question("> "), closed]);
            }
            catch (err) {
                if (err && typeof err === "object" && ("code" in err || "name" in err)) {
                    const e = err;
                    if (e.code === "ABORT_ERR" || e.name === "AbortError") {
                        logger.info("\nExiting.");
                        break;
                    }
                }
                throw err;
            }
            if (input === null) {
                logger.info("\nExiting.");
                break;
            }
            if (await handleInput(input.trim(), state))
                break;
        }
    }
    finally {
        process.off("SIGINT", onSigint);
        usePromptInterface(null);
        rl.close();
        sessionStore.close();
        await Promise.allSettled([lspManager.shutdownAll(), mcpManager.shutdownAll()]);
    }
}
export async function startRepl(options) {
    resetSession();
    await initActiveModel();
    void initMcpInBackground();
    if (process.stdin.isTTY && process.stdout.isTTY) {
        await startTuiRepl(options?.resumeSessionId);
    }
    else {
        await startPlainRepl(options?.resumeSessionId);
    }
}
