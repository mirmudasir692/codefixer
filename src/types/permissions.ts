export type PermissionRisk = "read" | "write" | "exec" | "destructive";

export type PermissionDecision = "allow" | "ask" | "deny";

export type PermissionMode = "default" | "yes" | "yolo" | "read-only";

/** User response to an interactive approval prompt. */
export type ApprovalChoice = "yes" | "no" | "skip";

export interface DiffPreview {
  path: string;
  unified: string;
  added: number;
  removed: number;
  truncated: boolean;
}

export interface ApprovalRequest {
  tool: string;
  risk: PermissionRisk;
  title: string;
  target?: string;
  details?: string[];
  preview?: DiffPreview;
  deniedMessage?: string;
}

export type ApprovalSource = "policy" | "mode" | "non-interactive" | "user";

export type ApprovalResult =
  | { allowed: true; source: ApprovalSource }
  | { allowed: false; source: ApprovalSource; reason: string; skipped?: boolean };

export interface PathPermissionRule {
  glob: string;
  tools?: string[];
  decision: PermissionDecision;
}

export interface PermissionConfig {
  default: PermissionDecision;
  tools: Record<string, PermissionDecision>;
  paths: PathPermissionRule[];
}
