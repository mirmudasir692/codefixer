const DESTRUCTIVE_COMMAND_PATTERN =
  /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r|\bgit\s+reset\s+--hard|\bgit\s+clean\s+-[a-z]*f|\bgit\s+push\s+--force|\bdd\s+if=|\bmkfs\b|\bsudo\b|\bcurl\b[^|]*\|\s*(?:ba)?sh\b/i;

export function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE_COMMAND_PATTERN.test(command);
}
