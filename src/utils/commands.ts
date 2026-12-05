import type { PermissionMode } from "../types/permissions.js";

export type ModeToggleKind = "turbo" | "review";

const ON_WORDS = new Set(["on", "enable", "enabled", "yes"]);
const OFF_WORDS = new Set(["off", "disable", "disabled", "no"]);
const TURBO_WORDS = new Set(["yolo", "turbo", "auto"]);
const NORMAL_WORDS = new Set(["default", "normal", "build"]);

/**
 * Resolve the argument of `/turbo` or `/review-command` into a permission mode.
 *
 * `/turbo` is turbo-oriented: `on` enables auto-run, `off` restores approvals.
 * `/review-command` is approval-oriented: `on` requires review, `off` skips it.
 * With no argument both commands toggle the current state.
 */
export function resolveModeToggle(
  current: PermissionMode,
  rawArg: string,
  kind: ModeToggleKind,
): PermissionMode | null {
  const arg = rawArg.trim().toLowerCase();

  if (!arg || arg === "toggle") {
    if (kind === "turbo") return current === "yolo" ? "default" : "yolo";
    return current === "default" ? "yolo" : "default";
  }

  const wantsOn = ON_WORDS.has(arg);
  const wantsOff = OFF_WORDS.has(arg);

  if (kind === "turbo") {
    if (wantsOn || TURBO_WORDS.has(arg)) return "yolo";
    if (wantsOff || NORMAL_WORDS.has(arg)) return "default";
  } else {
    if (wantsOn || NORMAL_WORDS.has(arg)) return "default";
    if (wantsOff || TURBO_WORDS.has(arg)) return "yolo";
  }

  return null;
}
