import path from "node:path";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { codeAgent, getActiveConfiguredModel, MODEL_ID } from "./agent.js";
import { registry } from "./registry.js";
import { buildProjectContext, markProjectContextDirty } from "./projectContext.js";
import { resolveModelNumCtx } from "./models.js";
import { contextBudgetGuard } from "./contextBudget.js";
import { repoMapper } from "./repomap.js";
import {
  safeParse,
  extractTextToolCalls,
  logger,
  mutationPath,
  runWithCodemodeHook,
  extractToolError,
  extractToolOutputErrors,
  toolCallKey,
  isContextLengthError,
  looksLikeProgressUpdate,
} from "../utils/index.js";
import type {
  TurnResult,
  StopReason,
  AgentCallResponse,
  TurnMetrics,
  TurnToolCallMetric,
} from "../types/index.js";

const MAX_TOOL_ROUNDS = 20;
const MAX_CONTINUATIONS = 2;
const MAX_FILE_MUTATIONS = 3;
const MAX_REPEATED_FAILURES = 2;
const DUPLICATE_CALL_NOTICE =
  "STOP: this exact tool call already ran in this turn and its result is above. Do not repeat it. Change the arguments (check them with codemode.describe(name)) or answer the user in plain English.";
const MUTATING_TOOLS = new Set([
  "write_file",
  "edit_file",
  "insert_file",
  "replace_lines",
  "delete_file",
  "move_file",
  "copy_file",
  "apply_patch",
  "multi_edit",
  "undo_edit",
  "edit_notebook",
  "rename_symbol",
  "format_file",
]);

const MAX_REPO_MUTATIONS = 2;

function repoMutationKey(toolName: string, args: unknown): string | null {
  if (toolName === "git_commit") return "git_commit";
  if (!args || typeof args !== "object") return null;

  const action = (args as { action?: unknown }).action;
  if (toolName === "git_branch" && (action === "create" || action === "switch")) {
    return `git_branch:${String(action)}`;
  }
  if (toolName === "git_worktree" && (action === "add" || action === "remove")) {
    return `git_worktree:${String(action)}`;
  }
  return null;
}

function composePromptHistory(
  projectContext: string,
  history: string,
  attachments: string,
  workingHistory: string,
): string {
  return [projectContext, history, attachments, workingHistory].filter(Boolean).join("\n\n");
}

export async function runTurn(
  userInput: string,
  history: string,
  options?: { maxRounds?: number; signal?: AbortSignal },
): Promise<TurnResult> {
  const turnStartMs = Date.now();
  const maxRounds = options?.maxRounds ?? MAX_TOOL_ROUNDS;
  const signal = options?.signal;
  const abortError = (): Error => new Error("Turn aborted");
  const throwIfAborted = (): void => {
    if (signal?.aborted) {
      throw abortError();
    }
  };
  // Race provider/tool work against the abort signal so a double-Esc returns
  // control to the REPL immediately instead of waiting for the model to finish.
  const abortable = <T>(promise: Promise<T>): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        reject(abortError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };
  throwIfAborted();
  let currentProjectContext = await abortable(buildProjectContext({ modelName: MODEL_ID }));
  let currentHistory = history;
  let attachments = "";
  let workingHistory = "";

  const mentions = [...new Set([...userInput.matchAll(/@([a-zA-Z0-9_.\-/]+)/g)].map((m) => m[1]))];

  if (mentions.length > 0) {
    const attachedSnippets: string[] = [];
    for (const mentionPath of mentions) {
      try {
        const full = path.resolve(process.cwd(), mentionPath);
        if (!existsSync(full)) continue;
        const stat = statSync(full);
        if (stat.isFile()) {
          const raw = readFileSync(full, "utf-8");
          const preview = raw.length > 4000 ? raw.slice(0, 4000) + "\n... [truncated]" : raw;
          attachedSnippets.push(
            `[Attached context for @${mentionPath} (${full})]:\n\`\`\`\n${preview}\n\`\`\``,
          );
        } else if (stat.isDirectory()) {
          const entries = readdirSync(full, { withFileTypes: true })
            .slice(0, 50)
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
          const listing = entries.length > 0 ? entries.join("\n") : "(empty directory)";
          attachedSnippets.push(
            `[Attached directory for @${mentionPath} (${full})]:\n${listing}\n` +
              `Note: @${mentionPath} refers to the directory "${full}". Place or inspect any files requested for @${mentionPath} inside "${full}".`,
          );
        }
      } catch {}
    }
    if (attachedSnippets.length > 0) {
      attachments = attachedSnippets.join("\n\n");
    }
  }

  if (!codeAgent) {
    return {
      text: "⚠ No model configured. Please run /configure-model to add an LLM provider and model.",
      transcriptLine: `User: ${userInput}\nAssistant: No model configured.`,
      toolRounds: 0,
      finished: true,
    };
  }

  const agent = codeAgent;
  const numCtx = resolveModelNumCtx(getActiveConfiguredModel(), MODEL_ID);
  const budgetConfig = contextBudgetGuard.buildConfig(numCtx);
  const emergencyConfig = contextBudgetGuard.buildConfig(Math.max(2048, Math.floor(numCtx * 0.5)), {
    safetyRatio: 0.75,
    compactionTriggerRatio: 0.5,
  });

  let estimatedInputTokens = 0;
  let providerInputTokens = 0;
  let providerOutputTokens = 0;
  let hasProviderUsage = false;
  const toolCallMetrics: TurnToolCallMetric[] = [];
  let schemaErrors = 0;
  let executionErrors = 0;
  let duplicateCalls = 0;
  let textFallbackCalls = 0;

  const recordResponseUsage = (res: AgentCallResponse): void => {
    const usage = res.usage;
    if (!usage) return;
    const inTok = usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens;
    const outTok = usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens;
    if (typeof inTok === "number") {
      providerInputTokens += inTok;
      hasProviderUsage = true;
    }
    if (typeof outTok === "number") {
      providerOutputTokens += outTok;
      hasProviderUsage = true;
    }
  };

  const compactAndCompose = (inputText: string, cfg = budgetConfig): string => {
    const compacted = contextBudgetGuard.compactForTurn(
      {
        projectContext: currentProjectContext,
        history: currentHistory,
        workingHistory: [attachments, workingHistory].filter(Boolean).join("\n\n"),
        userInput: inputText,
      },
      cfg,
    );
    if (compacted.compacted) {
      currentProjectContext = compacted.projectContext;
      currentHistory = compacted.history;
      attachments = "";
      workingHistory = compacted.workingHistory;
      logger.warn(`[context] Compacted (${compacted.actions.join(", ")})`);
    }
    const usage = contextBudgetGuard.measureUsage(
      {
        projectContext: currentProjectContext,
        history: currentHistory,
        workingHistory: [attachments, workingHistory].filter(Boolean).join("\n\n"),
        userInput: inputText,
      },
      cfg,
    );
    estimatedInputTokens += usage.estimatedTokens;
    return composePromptHistory(currentProjectContext, currentHistory, attachments, workingHistory);
  };

  const callAgentSafely = async (inputText: string): Promise<AgentCallResponse> => {
    const promptHistory = compactAndCompose(inputText, budgetConfig);
    try {
      const res = (await abortable(
        agent({
          history: promptHistory,
          input: inputText,
        }) as unknown as Promise<AgentCallResponse>,
      )) as unknown as AgentCallResponse;
      recordResponseUsage(res);
      return res;
    } catch (err: unknown) {
      if (!isContextLengthError(err)) throw err;
      logger.warn("[context] Context limit hit (400); compacting and retrying...");
      const reducedHistory = compactAndCompose(inputText, emergencyConfig);
      const res = (await abortable(
        agent({
          history: reducedHistory,
          input: inputText,
        }) as unknown as Promise<AgentCallResponse>,
      )) as unknown as AgentCallResponse;
      recordResponseUsage(res);
      return res;
    }
  };

  const resumeSafely = async (
    currentResponse: AgentCallResponse,
    payload: unknown,
  ): Promise<AgentCallResponse> => {
    const maxOutputTokens = Math.max(400, Math.floor(budgetConfig.numCtx * 0.25));
    const cappedPayload = contextBudgetGuard.capToolOutputs(payload, maxOutputTokens);
    try {
      const res = (await abortable(
        currentResponse.resume(cappedPayload),
      )) as unknown as AgentCallResponse;
      recordResponseUsage(res);
      return res;
    } catch (err: unknown) {
      if (!isContextLengthError(err)) throw err;
      logger.warn("[context] Context limit hit on resume; truncating tool output and retrying...");
      const emergencyPayload = contextBudgetGuard.capToolOutputs(payload, 300);
      const res = (await abortable(
        currentResponse.resume(emergencyPayload),
      )) as unknown as AgentCallResponse;
      recordResponseUsage(res);
      return res;
    }
  };

  let response = await callAgentSafely(userInput);
  let rounds = 0;
  let finished = false;
  let finishSummary: string | undefined;
  let stopReason: StopReason = null;
  let totalMutations = 0;
  let stalledRounds = 0;
  let continuations = 0;
  const executedCalls = new Map<string, string>();
  const mutationCounts = new Map<string, number>();
  const changedFiles = new Set<string>();
  let repoMutations = 0;
  const wantsChange =
    /\b(write|create|add|edit|change|modify|fix|implement|refactor|update|remove|delete|rename)\b/i.test(
      userInput,
    );

  const failureCounts = new Map<string, number>();
  const fatalErrors: string[] = [];

  const executeWithCodemodeHook = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithCodemodeHook((toolName, toolArgs, stage, result) => {
      if (stage === "before" && fatalErrors.length > 0) {
        throw new Error(`Aborted: ${fatalErrors[0]}`);
      }
      const repoKey = repoMutationKey(toolName, toolArgs);
      if (stage === "after") {
        const failure = extractToolError(result);
        if (failure) {
          const count = (failureCounts.get(failure) ?? 0) + 1;
          failureCounts.set(failure, count);
          if (count >= MAX_REPEATED_FAILURES && fatalErrors.length === 0) {
            fatalErrors.push(failure);
          }
          return;
        }
        const outObj = result as { ok?: boolean } | null;
        if (repoKey && outObj?.ok !== false) {
          repoMutations++;
        }
      }
      if (stage === "before" && repoKey && repoMutations >= MAX_REPO_MUTATIONS) {
        stopReason = "mutation-limit";
        throw new Error(
          `[${toolName} BLOCKED] ${repoMutations} repository-state changes already ran in this turn. ` +
            "Stop and summarize what was done.",
        );
      }
      if (!MUTATING_TOOLS.has(toolName)) return;
      const targetPath = mutationPath(toolArgs);
      if (stage === "before") {
        const used = mutationCounts.get(targetPath) ?? 0;
        if (targetPath && used >= MAX_FILE_MUTATIONS) {
          stopReason = "mutation-limit";
          throw new Error(
            `[${toolName} BLOCKED] ${targetPath} has already been modified ${used} times in this turn. Stop editing and summarize what was done.`,
          );
        }
        return;
      }
      const outObj = result as { ok?: boolean } | null;
      if (outObj?.ok !== false) {
        const used = (mutationCounts.get(targetPath) ?? 0) + 1;
        mutationCounts.set(targetPath, used);
        totalMutations++;
        if (targetPath) {
          changedFiles.add(targetPath);
          repoMapper.invalidate(targetPath);
          markProjectContextDirty();
        }
        if (used >= MAX_FILE_MUTATIONS) stopReason = "mutation-limit";
      }
    }, fn);

  while (true) {
    throwIfAborted();
    if (response.toolCalls && response.toolCalls.length > 0) {
      if (++rounds > maxRounds) {
        stopReason = "round-limit";
        finished = true;
        break;
      }
      const hasFinish = response.toolCalls.some((c: { name: string }) => c.name === "finish");
      const callKeys = response.toolCalls.map((c) => toolCallKey(c.name, safeParse(c.args)));

      if (!hasFinish && callKeys.every((key) => executedCalls.has(key))) {
        duplicateCalls += response.toolCalls.length;
        for (const call of response.toolCalls) {
          toolCallMetrics.push({
            name: call.name,
            source: "native",
            schemaValid: true,
            succeeded: false,
            duplicate: true,
            error: "duplicate-call",
          });
        }
        if (++stalledRounds >= 2) {
          stopReason = "stalled";
          finished = true;
          break;
        }
        const priorResults = callKeys
          .map((key) => executedCalls.get(key))
          .filter((v): v is string => Boolean(v))
          .join("\n");
        const notice = priorResults
          ? `${DUPLICATE_CALL_NOTICE}\nPrevious result:\n${priorResults}\nAnswer the user now in plain English using this result without calling any tool.`
          : DUPLICATE_CALL_NOTICE;
        response = await resumeSafely(response, notice);
        continue;
      }

      for (const call of response.toolCalls) {
        const args = safeParse<Record<string, unknown>>(call.args);
        logger.toolCall(call.name, args);
        if (call.name === "finish" && args && typeof args === "object" && "summary" in args) {
          finishSummary = typeof args.summary === "string" ? args.summary : undefined;
        }
      }

      stalledRounds = 0;

      let outputs: unknown;
      try {
        outputs = await abortable(executeWithCodemodeHook(() => response.executeTools()));
        // Mirascope returns ToolOutput[] here, not a single result object.
        // Inspect each entry so a failed native call is not recorded as a
        // success just because the array itself has no `ok` field.
        const callErrors = extractToolOutputErrors(outputs, response.toolCalls.length);
        const batchErr = callErrors.find((error): error is string => Boolean(error)) ?? null;
        if (batchErr) executionErrors += callErrors.filter(Boolean).length;
        response.toolCalls.forEach((call, index) => {
          const error = callErrors[index];
          toolCallMetrics.push({
            name: call.name,
            source: "native",
            schemaValid: true,
            succeeded: !error,
            duplicate: false,
            ...(error ? { error } : {}),
          });
        });
      } catch (e: unknown) {
        throwIfAborted();
        const err = e instanceof Error ? e : new Error(String(e));
        executionErrors += response.toolCalls.length;
        for (const call of response.toolCalls) {
          toolCallMetrics.push({
            name: call.name,
            source: "native",
            schemaValid: true,
            succeeded: false,
            duplicate: false,
            error: err.message,
          });
        }
        logger.toolError("tool batch", err);
        for (const key of callKeys) executedCalls.set(key, `Error: ${err.message}`);
        response = await resumeSafely(
          response,
          `Tool execution failed: ${err.message}. Re-emit with valid arguments or answer in plain English.`,
        );
        continue;
      }

      const outputPreview = JSON.stringify(outputs ?? null).slice(0, 2000);
      for (const key of callKeys) executedCalls.set(key, outputPreview);

      for (const call of response.toolCalls) {
        if (!MUTATING_TOOLS.has(call.name)) continue;
        const p = mutationPath(safeParse(call.args));
        const used = (mutationCounts.get(p) ?? 0) + 1;
        mutationCounts.set(p, used);
        totalMutations++;
        if (p) {
          changedFiles.add(p);
          repoMapper.invalidate(p);
          markProjectContextDirty();
        }
        if (used >= MAX_FILE_MUTATIONS) stopReason = "mutation-limit";
      }

      for (const call of response.toolCalls) {
        if (!repoMutationKey(call.name, safeParse(call.args))) continue;
        repoMutations++;
        if (repoMutations >= MAX_REPO_MUTATIONS) stopReason = "mutation-limit";
      }

      if (fatalErrors.length > 0) stopReason = "tool-error";

      if (hasFinish || stopReason === "mutation-limit" || stopReason === "tool-error") {
        finished = true;
        break;
      }
      response = await resumeSafely(response, outputs);
      continue;
    }

    const text = response.text() ?? "";
    const textCalls = extractTextToolCalls(text);
    if (textCalls.length === 0) {
      // Weak local models often end a turn by narrating the next step
      // ("Next, let's inspect…") instead of actually calling a tool. When the
      // model stopped mid-task, nudge it to continue a few times instead of
      // treating the narration as the final answer.
      const madeNoProgress = wantsChange && totalMutations === 0;
      const stoppedMidTask = (rounds > 0 && looksLikeProgressUpdate(text)) || madeNoProgress;
      if (continuations < MAX_CONTINUATIONS && stoppedMidTask) {
        continuations++;
        logger.warn(`[kernel] Model stopped mid-task; requesting continuation ${continuations}`);
        response = await resumeSafely(
          response,
          "You stopped before completing the task. Do not summarize yet and do not ask the user to continue. " +
            "Take the next concrete step now by calling a tool. " +
            (wantsChange
              ? "The user asked for changes and no file has been modified yet: call the appropriate edit tool with the real new content."
              : "Continue the investigation with the next tool call, then report what you found."),
        );
        continue;
      }
      break;
    }
    if (++rounds > maxRounds) {
      stopReason = "round-limit";
      finished = true;
      break;
    }

    const results: string[] = [];
    const mutatedThisRound: string[] = [];
    let sawFinish = false;
    let blocked = false;
    let executedThisRound = 0;

    for (const call of textCalls) {
      textFallbackCalls++;
      const args = safeParse<Record<string, unknown>>(call.args);

      if (args === null && call.args.trim() !== "null") {
        schemaErrors++;
        toolCallMetrics.push({
          name: call.name,
          source: "text-fallback",
          schemaValid: false,
          succeeded: false,
          duplicate: false,
          error: "invalid-json-args",
        });
        const parseError =
          `${call.name} arguments could not be parsed as JSON. ` +
          `Re-emit this tool call with strict JSON: escape newlines as \\n and ` +
          `double quotes as \\" inside string values. Received: ${call.args.slice(0, 200)}`;
        logger.warn(parseError);
        results.push(`[${call.name} FAILED] ${parseError}`);
        continue;
      }

      const callKey = `${call.name}:${JSON.stringify(args)}`;

      if (executedCalls.has(callKey)) {
        duplicateCalls++;
        toolCallMetrics.push({
          name: call.name,
          source: "text-fallback",
          schemaValid: true,
          succeeded: false,
          duplicate: true,
          error: "duplicate-call",
        });
        results.push(
          `[${call.name}] STOP: this exact call already ran earlier in this turn and its result is above. Do not retry it. If it failed, change your approach (e.g., use write_file to create a missing file) or reply with a short summary.`,
        );
        continue;
      }

      logger.toolCall(call.name, args);

      if (call.name === "finish") {
        toolCallMetrics.push({
          name: call.name,
          source: "text-fallback",
          schemaValid: true,
          succeeded: true,
          duplicate: false,
        });
        if (args && typeof args === "object" && "summary" in args) {
          finishSummary = typeof args.summary === "string" ? args.summary : undefined;
        }
        sawFinish = true;
        continue;
      }

      const repoKey = repoMutationKey(call.name, args);

      if (repoKey && repoMutations >= MAX_REPO_MUTATIONS) {
        blocked = true;
        const msg =
          `[${call.name} BLOCKED] ${repoMutations} repository-state changes already ran in this turn. ` +
          "Stop and summarize what was done.";
        logger.warn(msg);
        results.push(msg);
        continue;
      }

      if (MUTATING_TOOLS.has(call.name)) {
        const targetPath = mutationPath(args);
        const used = mutationCounts.get(targetPath) ?? 0;
        if (targetPath && used >= MAX_FILE_MUTATIONS) {
          blocked = true;
          const msg =
            `[${call.name} BLOCKED] ${targetPath} has already been modified ${used} times ` +
            `in this turn. Stop editing and summarize what was done.`;
          logger.warn(msg);
          results.push(msg);
          continue;
        }
      }

      try {
        executedThisRound++;
        const out = await abortable(
          executeWithCodemodeHook(() => registry.execute(call.name, args)),
        );
        const serializedOut = JSON.stringify(out).slice(0, 4000);
        executedCalls.set(callKey, serializedOut.slice(0, 2000));
        const outObj = out as { ok?: boolean } | null;
        const callErr = extractToolError(out);
        if (callErr) executionErrors++;
        toolCallMetrics.push({
          name: call.name,
          source: "text-fallback",
          schemaValid: true,
          succeeded: !callErr && outObj?.ok !== false,
          duplicate: false,
          ...(callErr ? { error: callErr } : {}),
        });
        if (MUTATING_TOOLS.has(call.name) && outObj?.ok !== false) {
          const targetPath = mutationPath(args);
          mutationCounts.set(targetPath, (mutationCounts.get(targetPath) ?? 0) + 1);
          totalMutations++;
          mutatedThisRound.push(targetPath);
          if (targetPath) {
            changedFiles.add(targetPath);
            repoMapper.invalidate(targetPath);
            markProjectContextDirty();
          }
        }
        if (repoKey && outObj?.ok !== false) {
          repoMutations++;
          if (repoMutations >= MAX_REPO_MUTATIONS) stopReason = "mutation-limit";
        }
        results.push(`[${call.name} result]\n${serializedOut}`);
      } catch (e: unknown) {
        throwIfAborted();
        const err = e instanceof Error ? e : new Error(String(e));
        executionErrors++;
        toolCallMetrics.push({
          name: call.name,
          source: "text-fallback",
          schemaValid: true,
          succeeded: false,
          duplicate: false,
          error: err.message,
        });
        logger.toolError(call.name, err);
        results.push(`[${call.name} FAILED] ${err.message}`);
      }
    }

    if (sawFinish) {
      finished = true;
      break;
    }

    if (blocked) {
      stopReason = "mutation-limit";
      finished = true;
      break;
    }

    if (fatalErrors.length > 0) {
      stopReason = "tool-error";
      finished = true;
      break;
    }

    if (executedThisRound === 0) {
      if (++stalledRounds >= 2) {
        stopReason = "stalled";
        finished = true;
        break;
      }
    } else {
      stalledRounds = 0;
    }

    workingHistory +=
      `\nAssistant attempted tools:\n${textCalls.map((c) => `${c.name}(${c.args})`).join("\n")}\n` +
      `Tool results:\n${results.join("\n")}\n`;

    const nudge = mutatedThisRound.length
      ? ` You already modified ${[...new Set(mutatedThisRound)].join(", ")} in this turn — do NOT edit the same file again. If the task is complete, reply with one short sentence summarizing it.`
      : wantsChange
        ? " You have not modified any files yet. The user asked for a change: call write_file (full content) or edit_file (targeted change) now with the real new content. Do not call read_file again — its content is already above."
        : " If you need to inspect key files (such as package.json, README.md, config files, or source files) to answer accurately and completely, call read_file now. If you already have enough information, synthesize your findings and explain clearly in plain English.";
    const workingInput = `User request: "${userInput}".\nUse the tool results above to fulfill the user's request. If changes are needed, proceed with the appropriate edit tool. If you have completed the task or have the full answer, respond in plain English. Do not re-call any tool whose result is already displayed above.${nudge}`;
    response = await callAgentSafely(workingInput);
  }

  const rawText = response.text() ?? "";
  const cleanedText = rawText.replace(/```(?:json)?\s*\{[\s\S]*?\}\s*```/g, "").trim();
  const looksLikeToolCall = /^\s*```?(?:json)?\s*\{\s*"name"\s*:/.test(rawText);
  const files = [...changedFiles];
  const filesSummary =
    files.length > 3
      ? `${files.slice(0, 3).join(", ")} and ${files.length - 3} more`
      : files.join(", ");
  const changeNoun = totalMutations === 1 ? "change" : "changes";

  let answer =
    finishSummary ||
    (cleanedText.length > 0 ? cleanedText : looksLikeToolCall ? "" : rawText.trim());

  if (!answer && totalMutations > 0) {
    answer = `✓ Done — changed ${filesSummary} (${totalMutations} ${changeNoun}). /history to review, /undo to revert.`;
  } else if (!answer && rounds > 0 && !stopReason) {
    answer = "✓ Done.";
  }

  if (stopReason === "tool-error") {
    answer = `⚠ Stopped: a tool kept failing with the same error — ${fatalErrors[0]}`;
  } else if (stopReason) {
    if (totalMutations === 0) {
      answer = wantsChange
        ? "⚠ Nothing was changed — I couldn't complete that. Try rephrasing, or reply to continue."
        : "⚠ Could not complete an answer from the tool outputs. Try asking a more specific question.";
    } else if (stopReason !== "stalled") {
      answer = `✓ Changed ${filesSummary} (${totalMutations} ${changeNoun}), but I stopped early — the task may be incomplete. Reply to continue.`;
    }
  }

  const metrics: TurnMetrics = {
    durationMs: Date.now() - turnStartMs,
    estimatedInputTokens,
    ...(hasProviderUsage ? { providerInputTokens, providerOutputTokens } : {}),
    totalToolCalls: toolCallMetrics.length,
    schemaErrors,
    executionErrors,
    duplicateCalls,
    textFallbackCalls,
    toolCalls: toolCallMetrics,
    stopReason,
    changedFiles: files,
  };

  return {
    text: answer,
    transcriptLine: `User: ${userInput}\nAssistant: ${answer}\n${rounds ? `(used ${rounds} tool round(s))` : ""}`,
    toolRounds: rounds,
    finished,
    finishSummary,
    metrics,
  };
}
