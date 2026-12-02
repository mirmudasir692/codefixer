import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type {
  PathPermissionRule,
  PermissionConfig,
  PermissionDecision,
} from "../../types/permissions.js";

export const PERMISSIONS_FILENAME = "permissions.json";
export const PERMISSIONS_DIRNAME = ".codefixer";

const PermissionDecisionSchema = z.enum(["allow", "ask", "deny"]);

const PathPermissionRuleSchema = z
  .object({
    glob: z.string().min(1),
    tools: z.array(z.string().min(1)).optional(),
    decision: PermissionDecisionSchema,
  })
  .strict();

const PermissionConfigFileSchema = z
  .object({
    default: PermissionDecisionSchema.optional(),
    tools: z.record(z.string(), PermissionDecisionSchema).optional(),
    paths: z.array(PathPermissionRuleSchema).optional(),
  })
  .strict();

interface ParsedPermissionConfigFile {
  default?: PermissionDecision;
  tools?: Record<string, PermissionDecision>;
  paths?: PathPermissionRule[];
}

export interface LoadPermissionConfigOptions {
  cwd?: string;
  homeDir?: string;
}

export interface LoadedPermissionConfig {
  config: PermissionConfig;
  warnings: string[];
}

const DECISION_STRICTNESS: Record<PermissionDecision, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

export function createDefaultPermissionConfig(): PermissionConfig {
  return { default: "ask", tools: {}, paths: [] };
}

function stricter(current: PermissionDecision, candidate: PermissionDecision): PermissionDecision {
  return DECISION_STRICTNESS[candidate] > DECISION_STRICTNESS[current] ? candidate : current;
}

async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return null;
  }
}

function parseConfigFile(
  raw: string,
  filePath: string,
  warnings: string[],
): ParsedPermissionConfigFile | null {
  let json: unknown;

  try {
    json = JSON.parse(raw);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push(`Ignoring invalid permissions config at ${filePath}: ${message}`);
    return null;
  }

  const parsed = PermissionConfigFileSchema.safeParse(json);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue ? `${issue.path.join(".") || "root"}: ${issue.message}` : "invalid shape";
    warnings.push(`Ignoring invalid permissions config at ${filePath}: ${detail}`);
    return null;
  }

  return parsed.data;
}

interface ApplyConfigOptions {
  filePath: string;
  source: "global" | "project";
  target: PermissionConfig;
  warnings: string[];
}

async function applyConfigFile(options: ApplyConfigOptions): Promise<void> {
  const raw = await readOptionalFile(options.filePath);
  if (raw === null) return;

  const parsed = parseConfigFile(raw, options.filePath, options.warnings);
  if (!parsed) return;

  const projectConfig = options.source === "project";

  if (parsed.default) {
    const next = projectConfig && parsed.default === "allow" ? "ask" : parsed.default;
    if (projectConfig && parsed.default === "allow") {
      options.warnings.push(
        `Project permissions at ${options.filePath} cannot set default to "allow"; treating it as "ask".`,
      );
    }
    options.target.default = projectConfig ? stricter(options.target.default, next) : next;
  }

  for (const [tool, decision] of Object.entries(parsed.tools ?? {})) {
    const current = options.target.tools[tool] ?? options.target.default;
    const next = projectConfig && decision === "allow" ? "ask" : decision;

    if (projectConfig && decision === "allow") {
      options.warnings.push(
        `Project permissions at ${options.filePath} cannot allow "${tool}"; treating it as "ask".`,
      );
    }

    options.target.tools[tool] = projectConfig ? stricter(current, next) : next;
  }

  for (const rule of parsed.paths ?? []) {
    if (projectConfig && rule.decision === "allow") {
      options.warnings.push(
        `Project permissions at ${options.filePath} cannot add an allow path rule for "${rule.glob}"; treating it as "ask".`,
      );
      options.target.paths.push({ ...rule, decision: "ask" });
    } else {
      options.target.paths.push(rule);
    }
  }
}

export async function loadPermissionConfig(
  options: LoadPermissionConfigOptions = {},
): Promise<LoadedPermissionConfig> {
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? homedir();
  const warnings: string[] = [];
  const config = createDefaultPermissionConfig();

  await applyConfigFile({
    filePath: path.join(homeDir, PERMISSIONS_DIRNAME, PERMISSIONS_FILENAME),
    source: "global",
    target: config,
    warnings,
  });

  await applyConfigFile({
    filePath: path.join(cwd, PERMISSIONS_DIRNAME, PERMISSIONS_FILENAME),
    source: "project",
    target: config,
    warnings,
  });

  return { config, warnings };
}
