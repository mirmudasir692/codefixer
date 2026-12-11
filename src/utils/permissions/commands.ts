const TOKEN_PATTERN = /"[^"]*"|'[^']*'|\S+/g;
const COMMAND_SEPARATOR = /\s*(?:&&|\|\||[;|])\s*/;

function tokenize(segment: string): string[] {
  return (segment.match(TOKEN_PATTERN) ?? []).map((token) =>
    token.replace(/^["']|["']$/g, "").toLowerCase(),
  );
}

function executableName(token: string | undefined): string {
  if (!token) return "";
  const parts = token.split(/[\\/]/);
  return (parts[parts.length - 1] ?? "").replace(/\.(exe|cmd|bat)$/i, "");
}

/**
 * Classify shell commands by executable and flags rather than a single regex.
 * Flag order and long forms must not change the decision, and chained commands
 * are checked segment by segment. False positives are preferable here: this
 * feeds the approval gate, so an unknown form must fall back to asking.
 */
export function isDestructiveCommand(command: string): boolean {
  // Piped remote installers (`curl … | sh`) are destructive even though each
  // half looks harmless on its own.
  if (/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i.test(command)) return true;

  for (const segment of command.split(COMMAND_SEPARATOR)) {
    const tokens = tokenize(segment);
    const exe = executableName(tokens[0]);
    const args = tokens.slice(1);
    if (!exe) continue;

    if (["rm", "rmdir", "unlink", "shred"].includes(exe)) return true;

    if (exe === "git") {
      const subcommand = args.find((arg) => !arg.startsWith("-"));
      if (subcommand === "reset" && args.some((arg) => arg === "--hard")) return true;
      if (subcommand === "clean") return true;
      if (subcommand === "rebase") return true;
      if (
        subcommand === "push" &&
        args.some((arg) => arg === "-f" || arg === "--force" || arg.startsWith("--force="))
      ) {
        return true;
      }
      if (subcommand === "commit" && args.some((arg) => arg === "--amend")) return true;
    }

    if (exe === "find" && args.some((arg) => arg === "-delete" || arg === "-exec")) return true;
    if (exe === "dd" || exe.startsWith("mkfs") || exe === "sudo") return true;

    if (["sh", "bash", "zsh", "node", "python", "python3"].includes(exe)) {
      const inner = args.join(" ");
      if (
        /\b(?:rm|rmdir|shred|dd|mkfs)\b/.test(inner) ||
        /\bgit\s+(?:reset\s+--hard|clean|rebase)\b/.test(inner)
      ) {
        return true;
      }
    }
  }

  return false;
}
