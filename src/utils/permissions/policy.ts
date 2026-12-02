import type {
  ApprovalRequest,
  PathPermissionRule,
  PermissionConfig,
  PermissionDecision,
  PermissionMode,
} from "../../types/permissions.js";

const REGEX_SPECIAL_CHARS = new Set(["+", "^", "$", "(", ")", "{", "}", "|", "[", "]", "\\", "."]);

function normalizePath(target: string): string {
  return target.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function globToRegExp(glob: string): RegExp {
  const normalized = normalizePath(glob);
  let pattern = "^";

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];

    if (char === "*") {
      if (normalized[i + 1] === "*") {
        pattern += ".*";
        i++;
        if (normalized[i + 1] === "/") i++;
      } else {
        pattern += "[^/]*";
      }
    } else if (char === "?") {
      pattern += "[^/]";
    } else if (REGEX_SPECIAL_CHARS.has(char)) {
      pattern += `\\${char}`;
    } else {
      pattern += char;
    }
  }

  return new RegExp(`${pattern}$`);
}

function ruleMatches(rule: PathPermissionRule, request: ApprovalRequest): boolean {
  if (!request.target) return false;
  if (rule.tools && !rule.tools.includes(request.tool)) return false;
  return globToRegExp(rule.glob).test(normalizePath(request.target));
}

export function evaluatePermission(
  request: ApprovalRequest,
  config: PermissionConfig,
  mode: PermissionMode,
): PermissionDecision {
  if (request.risk === "read") return "allow";
  if (mode === "read-only") return "deny";
  if (mode === "yolo") return "allow";
  if (mode === "yes" && request.risk !== "destructive") return "allow";

  const toolDecision = config.tools[request.tool] ?? config.default;
  if (toolDecision === "deny") return "deny";

  const matchingRules = config.paths.filter((rule) => ruleMatches(rule, request));

  if (matchingRules.some((rule) => rule.decision === "deny")) return "deny";
  if (matchingRules.some((rule) => rule.decision === "allow")) return "allow";

  return toolDecision;
}
