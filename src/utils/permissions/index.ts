import type {
  ApprovalChoice,
  ApprovalRequest,
  ApprovalResult,
  PermissionConfig,
  PermissionMode,
} from "../../types/permissions.js";
import { renderApproval } from "../../ui/approval.js";
import { confirm, confirmChoice, confirmDestructive, playApprovalSound } from "../cli.js";
import { logger } from "../logger.js";
import { loadPermissionConfig } from "./config.js";
import { evaluatePermission } from "./policy.js";

export * from "./config.js";
export * from "./policy.js";
export * from "./commands.js";

export interface ApprovalDependencies {
  confirm: (question: string) => Promise<boolean>;
  confirmDestructive: (question: string) => Promise<boolean>;
  confirmChoice?: (question: string, destructive: boolean) => Promise<ApprovalChoice>;
  playSound?: () => void;
  render: (request: ApprovalRequest) => void;
  isInteractive: boolean;
  config: PermissionConfig;
}

let activeMode: PermissionMode = "default";
let configuredConfig: PermissionConfig | undefined;
let cachedConfig: PermissionConfig | undefined;

export function configurePermissions(
  options: { mode?: PermissionMode; config?: PermissionConfig | null } = {},
): void {
  if (options.mode) activeMode = options.mode;
  if (options.config !== undefined) {
    configuredConfig = options.config ?? undefined;
    cachedConfig = options.config ?? undefined;
  }
}

export function resetPermissions(): void {
  activeMode = "default";
  configuredConfig = undefined;
  cachedConfig = undefined;
}

export function getPermissionMode(): PermissionMode {
  return activeMode;
}

/** Switch permission mode at runtime (used by the `/turbo` REPL command). */
export function setPermissionMode(mode: PermissionMode): void {
  activeMode = mode;
}

function denyReason(request: ApprovalRequest, mode: PermissionMode): string {
  if (mode === "read-only") {
    return `Denied by --read-only mode: ${request.tool} is not allowed.`;
  }
  return `Permission denied by policy for ${request.tool}.`;
}

async function resolveConfig(deps: Partial<ApprovalDependencies>): Promise<PermissionConfig> {
  if (deps.config) return deps.config;
  if (configuredConfig) return configuredConfig;
  if (cachedConfig) return cachedConfig;

  const loaded = await loadPermissionConfig();
  for (const warning of loaded.warnings) logger.warn(warning);
  cachedConfig = loaded.config;
  return loaded.config;
}

export async function requestApproval(
  request: ApprovalRequest,
  deps: Partial<ApprovalDependencies> = {},
): Promise<ApprovalResult> {
  const config = await resolveConfig(deps);
  const decision = evaluatePermission(request, config, activeMode);

  if (decision === "allow") {
    return { allowed: true, source: activeMode === "default" ? "policy" : "mode" };
  }

  if (decision === "deny") {
    return {
      allowed: false,
      source: activeMode === "default" ? "policy" : "mode",
      reason: denyReason(request, activeMode),
    };
  }

  const isInteractive = deps.isInteractive ?? Boolean(process.stdin.isTTY);

  if (!isInteractive) {
    return {
      allowed: false,
      source: "non-interactive",
      reason:
        `Refusing to run ${request.tool} without an interactive terminal. ` +
        `Use --yes, --yolo, or add an allow rule to ~/.codefixer/permissions.json.`,
    };
  }

  const playSound = deps.playSound ?? playApprovalSound;
  playSound();

  const render = deps.render ?? renderApproval;
  render(request);

  const destructive = request.risk === "destructive";
  const question = destructive
    ? `Allow destructive ${request.tool}? Type "yes-really" to allow, "skip" to skip: `
    : `Allow ${request.tool}? [y]es / [n]o / [s]kip: `;

  let choice: ApprovalChoice;
  if (deps.confirmChoice) {
    choice = await deps.confirmChoice(question, destructive);
  } else if (deps.confirm || deps.confirmDestructive) {
    // Preserve the legacy boolean dependency for callers and tests.
    const allowed = destructive
      ? await (deps.confirmDestructive ?? confirmDestructive)(question)
      : await (deps.confirm ?? confirm)(question);
    choice = allowed ? "yes" : "no";
  } else {
    choice = await confirmChoice(question, destructive);
  }

  if (choice === "yes") return { allowed: true, source: "user" };

  if (choice === "skip") {
    return {
      allowed: false,
      source: "user",
      reason: `User skipped ${request.tool}. Continue without running it.`,
      skipped: true,
    };
  }

  return {
    allowed: false,
    source: "user",
    reason: request.deniedMessage ?? `User denied ${request.tool} permission.`,
  };
}
