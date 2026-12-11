import {
  ALT_SCREEN_OFF,
  ALT_SCREEN_ON,
  BOLD,
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_OFF,
  BRACKETED_PASTE_ON,
  BRACKETED_PASTE_START,
  CLEAR_SCREEN,
  CLEAR_TO_EOL,
  HIDE_CURSOR,
  HOME,
  KITTY_KEYBOARD_OFF,
  KITTY_KEYBOARD_ON,
  MOUSE_OFF,
  MOUSE_ON,
  NO_REVERSE,
  RESET,
  REVERSE,
  SHOW_CURSOR,
  colors,
  fit,
  paint,
  visualWidth,
  wrapText,
} from "./ansi.js";
import { welcomeLines } from "./banner.js";
import { getProjectFiles } from "../utils/path.js";
import type { TuiStatus, SlashCommand, FileSuggestion, ApprovalChoice } from "../types/index.js";

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "/help", description: "List all available interactive commands" },
  { name: "/model", description: "View or switch Ollama model" },
  { name: "/models", description: "List and choose configured models" },
  { name: "/configure-model", description: "Configure and store a new model" },
  { name: "/messages", description: "List conversation messages & change counts" },
  { name: "/mcp", description: "Inspect MCP servers, tools, reconnect, or disable" },
  { name: "/sessions", description: "List saved SQLite sessions" },
  { name: "/session", description: "Create, load, rename, or delete a session" },
  { name: "/history", description: "Show recent checkpoints & diff timeline" },
  { name: "/undo", description: "Revert the most recent file change" },
  { name: "/revert", description: "Revert files to earlier checkpoint" },
  { name: "/clear", description: "Clear current conversation screen" },
  { name: "/turbo", description: "Toggle auto-run mode (skip approval prompts)" },
  {
    name: "/review-command",
    description: "Toggle command review (yes/no/skip approvals)",
  },
  { name: "/exit", description: "Exit Codefixer" },
];

const MAX_TRANSCRIPT_LINES = 1000;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Translate Kitty keyboard-protocol sequences (CSI ... u) into the legacy
 * byte sequences the rest of the input handling already understands.
 * Shift+Enter becomes "\n" so it can be distinguished from plain Enter ("\r").
 */
export function decodeKittyInput(data: string): string {
  return data.replace(
    /\x1b\[(\d+)(?:;(\d+)(?::\d+)?)?u/g,
    (_match: string, codeText: string, modifierText?: string) => {
      const code = Number(codeText);
      const modifier = Number(modifierText ?? 1);
      const bits = Math.max(0, modifier - 1);
      const shift = (bits & 1) !== 0;
      const ctrl = (bits & 4) !== 0;

      if (code === 13) return shift ? "\n" : "\r";
      if (code === 9) return "\t";
      if (code === 127 || code === 8) return "\x7f";
      if (code === 27) return "\x1b";

      if (ctrl) {
        if (code >= 97 && code <= 122) return String.fromCharCode(code - 96);
        if (code >= 65 && code <= 90) return String.fromCharCode(code - 64);
        if (code === 91) return "\x1b";
        if (code === 32) return "\x00";
        return "";
      }

      if (code >= 32) {
        const char = String.fromCodePoint(code);
        return shift ? char.toUpperCase() : char;
      }
      return "";
    },
  );
}

/** Normalize clipboard text: CRLF/CR to LF, drop escapes/control characters, trim one trailing newline. */
export function normalizePastedText(text: string): string {
  const normalized = text
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
}

/**
 * Detect an unbracketed multi-line paste. A lone Enter key arrives as a single
 * "\r" chunk, while pasted text contains embedded line breaks (or a newline
 * followed by more text), so it should be inserted instead of submitted.
 */
export function isPasteLikeChunk(data: string): boolean {
  if (!data || !/[\r\n]/.test(data)) return false;
  const plain = data.replace(/\x1b\[[0-9;?<>]*[A-Za-z~]/g, "");
  const newlines = plain.match(/\r\n|[\r\n]/g) ?? [];
  if (newlines.length > 1) return true;
  const first = plain.search(/[\r\n]/);
  return first !== -1 && first < plain.length - 1;
}

const MOUSE_SGR_SEQUENCE = /\x1b\[<\d+;\d+;\d+[Mm]/g;
const MOUSE_X10_SEQUENCE = /\x1b\[M[\x20-\x7e]{3}/g;

/** Number of wheel ticks in a data chunk (positive = up, negative = down). */
export function decodeMouseWheel(data: string): number {
  let delta = 0;
  for (const match of data.matchAll(MOUSE_SGR_SEQUENCE)) {
    const button = Number(match[0].slice(3).split(";")[0]);
    if (button === 64) delta++;
    else if (button === 65) delta--;
  }
  for (const match of data.matchAll(MOUSE_X10_SEQUENCE)) {
    const button = match[0].charCodeAt(3) - 32;
    if (button === 64) delta++;
    else if (button === 65) delta--;
  }
  return delta;
}

function stripMouseSequences(data: string): string {
  return data.replace(MOUSE_SGR_SEQUENCE, "").replace(MOUSE_X10_SEQUENCE, "");
}

export class Tui {
  private active = false;
  private transcript: string[] = [];
  private welcome: string[] = [];
  private version = "";
  private placeholder = "Type a message…";
  private input = "";
  private cursor = 0;
  private awaitingInput = false;
  private pendingInput: ((value: string) => void) | null = null;
  private pendingConfirm: ((value: boolean) => void) | null = null;
  private confirmText = "";
  private confirmInput = "";
  private pendingChoice: ((value: ApprovalChoice) => void) | null = null;
  private choiceText = "";
  private choiceInput = "";
  private choiceDestructive = false;
  private commandHistory: string[] = [];
  private historyIndex = 0;
  private scrollOffset = 0;
  private status: TuiStatus = {
    mode: "Build",
    model: "",
    provider: "",
    cwd: "",
    branch: "",
  };
  private sessions: string[] = ["codefixer", "bash"];
  private busy = false;
  private spinnerIndex = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private renderScheduled = false;
  private hint = "";
  private hideSuggestions = false;
  private selectedSuggestionIndex = 0;
  private pasting = false;
  private pasteBuffer = "";
  private lastEscapeAt = 0;

  public getMatchingCommands(): SlashCommand[] {
    if (!this.input.startsWith("/") || this.hideSuggestions) return [];
    const spaceIndex = this.input.indexOf(" ");
    if (spaceIndex !== -1 && this.cursor > spaceIndex) return [];
    const query = this.input
      .slice(0, spaceIndex === -1 ? this.input.length : spaceIndex)
      .toLowerCase();
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.name.toLowerCase().startsWith(query) ||
        (query.length > 1 && cmd.name.toLowerCase().includes(query)),
    );
  }

  public getActiveMention(): { start: number; query: string } | null {
    if (this.hideSuggestions) return null;
    const textBefore = this.input.slice(0, this.cursor);
    const atIndex = textBefore.lastIndexOf("@");
    if (atIndex === -1) return null;

    if (atIndex > 0 && !/[\s([{"',:=]/.test(textBefore[atIndex - 1])) {
      return null;
    }

    const query = textBefore.slice(atIndex + 1);
    if (/\s/.test(query)) return null;

    return { start: atIndex, query };
  }

  public getMatchingFiles(): FileSuggestion[] {
    const mention = this.getActiveMention();
    if (!mention) return [];
    const files = getProjectFiles();
    const query = mention.query.toLowerCase();
    if (!query) {
      return files;
    }

    return files.filter(
      (f) =>
        f.path.toLowerCase().startsWith(query) ||
        f.name.toLowerCase().startsWith(query) ||
        f.path.toLowerCase().includes(query),
    );
  }

  public getActiveSuggestions(): {
    type: "command" | "file";
    title: string;
    items: { label: string; detail: string; value: string; isDir?: boolean }[];
  } | null {
    if (this.hideSuggestions) return null;

    const mention = this.getActiveMention();
    if (mention) {
      const files = this.getMatchingFiles();
      if (files.length === 0) return null;
      return {
        type: "file",
        title: " Files & Directories ",
        items: files.map((f) => ({
          label: f.isDir ? `📁 ${f.path}` : `📄 ${f.path}`,
          detail: f.isDir ? "directory" : "file",
          value: f.path,
          isDir: f.isDir,
        })),
      };
    }

    if (this.input.startsWith("/")) {
      const cmds = this.getMatchingCommands();
      if (cmds.length === 0) return null;
      return {
        type: "command",
        title: " Commands ",
        items: cmds.map((c) => ({
          label: c.name,
          detail: c.description,
          value: c.name,
        })),
      };
    }

    return null;
  }

  public onExit: (() => void) | null = null;
  public onInterrupt: (() => void) | null = null;

  public get isActive(): boolean {
    return this.active;
  }

  public start(status: Partial<TuiStatus> = {}, version = ""): void {
    if (this.active) return;
    this.active = true;
    this.status = { ...this.status, ...status };
    this.version = version;
    this.welcome = welcomeLines(version);

    process.stdout.write(
      ALT_SCREEN_ON + HIDE_CURSOR + KITTY_KEYBOARD_ON + BRACKETED_PASTE_ON + MOUSE_ON,
    );
    this.paintScreen();
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", this.onData);
    process.stdout.on("resize", this.onResize);
    this.render();
  }

  public destroy(): void {
    if (!this.active) return;
    this.active = false;
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    this.spinnerTimer = null;
    process.stdin.off("data", this.onData);
    process.stdout.off("resize", this.onResize);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write(
      MOUSE_OFF + BRACKETED_PASTE_OFF + KITTY_KEYBOARD_OFF + SHOW_CURSOR + ALT_SCREEN_OFF + RESET,
    );
    this.pendingInput?.("");
    this.pendingConfirm?.(false);
    this.pendingChoice?.("no");
    this.pendingInput = null;
    this.pendingConfirm = null;
    this.pendingChoice = null;
  }

  public print(text: string): void {
    if (!this.active) return;
    const cols = Math.max(48, process.stdout.columns || 100);
    const sidebarW = cols >= 96 ? 26 : 0;
    const mainW = cols - sidebarW;
    const maxWrapW = Math.max(30, mainW - 6);

    const previousLength = this.transcript.length;
    for (const rawLine of text.replace(/\r\n/g, "\n").split("\n")) {
      const formatted = this.formatLine(rawLine);
      const wrapped = wrapText(formatted, maxWrapW);
      for (const wLine of wrapped) {
        this.transcript.push(wLine);
      }
    }
    const added = this.transcript.length - previousLength;
    if (this.transcript.length > MAX_TRANSCRIPT_LINES) {
      this.transcript = this.transcript.slice(-MAX_TRANSCRIPT_LINES);
    }
    // Keep the user's scroll position anchored while the agent keeps printing.
    if (this.scrollOffset > 0 && added > 0) {
      this.scrollOffset = Math.min(
        this.scrollOffset + added,
        Math.max(0, this.transcript.length - 1),
      );
    }
    this.scheduleRender();
  }

  private formatLine(raw: string): string {
    if (!raw) return "";
    if (raw.includes("\x1b[")) return raw;

    if (raw.startsWith("# ")) return paint(raw, colors.white, BOLD);
    if (raw.startsWith("## ")) return paint(raw, colors.accent, BOLD);
    if (raw.startsWith("### ")) return paint(raw, colors.cyan, BOLD);
    if (raw.startsWith("✓ ")) return paint(raw, colors.green, BOLD);
    if (raw.startsWith("✗ ")) return paint(raw, colors.red, BOLD);
    if (raw.startsWith("⚠ ")) return paint(raw, colors.orange, BOLD);
    if (/^\s*[-*•]\s/.test(raw)) {
      return raw.replace(/^\s*[-*•]\s/, paint("  • ", colors.accent));
    }
    return paint(raw, colors.text);
  }

  public clear(): void {
    this.transcript = [];
    this.scrollOffset = 0;
    this.scheduleRender();
  }

  public setStatus(patch: Partial<TuiStatus>): void {
    this.status = { ...this.status, ...patch };
    this.scheduleRender();
  }

  public setSessions(sessions: string[]): void {
    this.sessions = sessions;
    this.scheduleRender();
  }

  /**
   * Resolve any approval prompt left open when a turn is interrupted. Without
   * this, the stale resolver swallows the next keystroke and can allow a tool
   * call belonging to the aborted turn.
   */
  public cancelPendingApprovals(): void {
    const confirm = this.pendingConfirm;
    const choice = this.pendingChoice;
    this.pendingConfirm = null;
    this.pendingChoice = null;
    this.confirmInput = "";
    this.choiceInput = "";
    this.choiceDestructive = false;
    confirm?.(false);
    choice?.("no");
    this.scheduleRender();
  }

  public setBusy(busy: boolean): void {
    this.busy = busy;
    if (!busy) {
      this.lastEscapeAt = 0;
      if (this.hint.startsWith("Press Esc again")) this.hint = "";
    }
    if (busy && !this.spinnerTimer) {
      this.spinnerTimer = setInterval(() => {
        this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER.length;
        this.scheduleRender();
      }, 90);
    } else if (!busy && this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
      this.scheduleRender();
    }
  }

  public prompt(placeholder = "Ask Codefixer anything…"): Promise<string> {
    this.placeholder = placeholder;
    // Preserve anything the user typed while the agent was running.
    if (!this.input) this.cursor = 0;
    this.cursor = Math.min(this.cursor, this.input.length);
    this.hint = "";
    this.hideSuggestions = false;
    this.selectedSuggestionIndex = 0;
    this.awaitingInput = true;
    this.historyIndex = this.commandHistory.length;
    return new Promise((resolve) => {
      this.pendingInput = resolve;
      this.scheduleRender();
    });
  }

  public confirm(question: string, destructive = false): Promise<boolean> {
    this.print(question);
    this.confirmText = destructive
      ? 'Type "yes-really" to confirm, anything else to abort'
      : "Allow? [y/N]";
    this.confirmInput = "";
    return new Promise((resolve) => {
      this.pendingConfirm = resolve;
      this.scheduleRender();
    });
  }

  public confirmChoice(question: string, destructive = false): Promise<ApprovalChoice> {
    this.print(question);
    this.choiceDestructive = destructive;
    this.choiceText = destructive
      ? 'Type "yes-really" to allow, "skip" to skip, Enter to deny'
      : "y = yes  ·  n = no  ·  s = skip";
    this.choiceInput = "";
    return new Promise((resolve) => {
      this.pendingChoice = resolve;
      this.scheduleRender();
    });
  }

  private onData = (data: Buffer): void => {
    if (!this.active) return;
    let chunk = data.toString("utf8");

    // Bracketed paste can be split across stdin chunks, so keep collecting
    // until the end marker arrives.
    if (this.pasting) {
      const end = chunk.indexOf(BRACKETED_PASTE_END);
      if (end === -1) {
        this.pasteBuffer += chunk;
        return;
      }
      this.pasteBuffer += chunk.slice(0, end);
      this.commitPaste(this.pasteBuffer);
      this.pasteBuffer = "";
      this.pasting = false;
      chunk = chunk.slice(end + BRACKETED_PASTE_END.length);
    }

    while (chunk.length > 0) {
      const start = chunk.indexOf(BRACKETED_PASTE_START);
      if (start === -1) {
        this.handleDecodedInput(chunk);
        return;
      }
      if (start > 0) this.handleDecodedInput(chunk.slice(0, start));
      const rest = chunk.slice(start + BRACKETED_PASTE_START.length);
      const end = rest.indexOf(BRACKETED_PASTE_END);
      if (end === -1) {
        this.pasting = true;
        this.pasteBuffer = rest;
        return;
      }
      this.commitPaste(rest.slice(0, end));
      chunk = rest.slice(end + BRACKETED_PASTE_END.length);
    }
  };

  private handleDecodedInput(raw: string): void {
    let s = decodeKittyInput(raw);
    if (!s) return;

    const wheelTicks = decodeMouseWheel(s);
    if (wheelTicks !== 0) this.scrollBy(wheelTicks * 3);
    s = stripMouseSequences(s);
    if (!s) return;

    if (this.pendingChoice) {
      this.handleChoiceKey(s);
      return;
    }
    if (this.pendingConfirm) {
      this.handleConfirmKey(s);
      return;
    }

    // While the agent is running a bare Esc is the interrupt gesture; two
    // presses (forwarded together or as separate chunks) abort the turn.
    if (this.busy && /^\x1b+$/.test(s)) {
      for (let i = 0; i < s.length; i++) this.registerInterruptEscape();
      return;
    }

    if (this.busy || this.awaitingInput) {
      if (isPasteLikeChunk(s)) {
        this.commitPaste(s);
      } else {
        this.handleInputKey(s, this.awaitingInput);
      }
      return;
    }

    if (s === "\x03" || s === "\x04") this.onExit?.();
  }

  private registerInterruptEscape(): void {
    const now = Date.now();
    if (now - this.lastEscapeAt <= 1200) {
      this.triggerInterrupt();
      return;
    }
    this.lastEscapeAt = now;
    this.hint = "Press Esc again to interrupt the running agent";
    this.scheduleRender();
  }

  private triggerInterrupt(): void {
    this.lastEscapeAt = 0;
    this.hint = "Interrupting…";
    this.scheduleRender();
    this.onInterrupt?.();
  }

  private scrollBy(delta: number): void {
    const max = Math.max(0, this.transcript.length - 1);
    this.scrollOffset = Math.min(max, Math.max(0, this.scrollOffset + delta));
    this.scheduleRender();
  }

  private commitPaste(text: string): void {
    const value = normalizePastedText(text);
    if (!value) return;

    if (this.pendingChoice) {
      if (this.choiceDestructive) this.choiceInput += value.replace(/\n/g, " ");
      this.scheduleRender();
      return;
    }
    if (this.pendingConfirm) {
      if (this.confirmText.startsWith("Type")) this.confirmInput += value.replace(/\n/g, " ");
      this.scheduleRender();
      return;
    }
    if (!this.busy && !this.awaitingInput) return;

    // Pasted newlines are always content, never a submit action.
    this.insertText(value);
    this.scheduleRender();
  }

  private submitInput(): void {
    const resolve = this.pendingInput;
    const value = this.input.trimEnd();
    this.awaitingInput = false;
    this.pendingInput = null;
    this.scrollOffset = 0;
    if (value) {
      this.commandHistory.push(value);
      const lines = value.split("\n");
      for (let index = 0; index < lines.length; index++) {
        const prefix = index === 0 ? "❯ " : "  ";
        this.print(paint(prefix, colors.accent, BOLD) + paint(lines[index], colors.white, BOLD));
      }
    }
    this.input = "";
    this.cursor = 0;
    resolve?.(value);
  }

  private getCursorLineInfo(): { line: number; column: number } {
    const before = this.input.slice(0, this.cursor);
    const line = (before.match(/\n/g) ?? []).length;
    const column = this.cursor - before.lastIndexOf("\n") - 1;
    return { line, column };
  }

  private getInputDisplayLines(): string[] {
    if (!this.input) return [paint(this.placeholder, colors.dim)];
    const { line: cursorLine, column: cursorCol } = this.getCursorLineInfo();
    return this.input.split("\n").map((line, index) => {
      if (index !== cursorLine) return paint(line, colors.text);
      const before = line.slice(0, cursorCol);
      const cursorChar = line[cursorCol] ?? " ";
      const after = line.slice(cursorCol + 1);
      return (
        paint(before, colors.text) + REVERSE + cursorChar + NO_REVERSE + paint(after, colors.text)
      );
    });
  }

  private insertText(text: string): void {
    this.input = this.input.slice(0, this.cursor) + text + this.input.slice(this.cursor);
    this.cursor += text.length;
    this.hint = "";
    this.hideSuggestions = false;
    this.selectedSuggestionIndex = 0;
  }

  private insertNewline(): void {
    this.insertText("\n");
  }

  private deleteBackward(): void {
    if (this.cursor === 0) return;
    this.input = this.input.slice(0, this.cursor - 1) + this.input.slice(this.cursor);
    this.cursor--;
    this.hideSuggestions = false;
    this.selectedSuggestionIndex = 0;
  }

  private clearInput(): void {
    this.input = "";
    this.cursor = 0;
    this.hideSuggestions = false;
  }

  private killToEndOfLine(): void {
    this.input = this.input.slice(0, this.cursor);
  }

  private handleInterrupt(): void {
    if (this.input.length > 0) {
      this.clearInput();
    } else {
      this.onExit?.();
    }
  }

  private moveCursorVertical(delta: number): boolean {
    if (!this.input.includes("\n")) return false;
    const { line: cursorLine, column } = this.getCursorLineInfo();
    const lineStarts = [0];
    for (let i = 0; i < this.input.length; i++) {
      if (this.input[i] === "\n") lineStarts.push(i + 1);
    }
    const targetLine = cursorLine + delta;
    if (targetLine < 0 || targetLine >= lineStarts.length) return false;
    const targetStart = lineStarts[targetLine];
    const targetEnd =
      targetLine + 1 < lineStarts.length ? lineStarts[targetLine + 1] - 1 : this.input.length;
    this.cursor = Math.min(targetStart + column, targetEnd);
    return true;
  }

  private acceptSuggestion(): void {
    const suggestions = this.getActiveSuggestions();
    if (!suggestions || suggestions.items.length === 0) return;
    const chosen = suggestions.items[this.selectedSuggestionIndex % suggestions.items.length];
    if (!chosen) return;

    if (suggestions.type === "file") {
      const mention = this.getActiveMention();
      if (!mention) return;
      const insert = `@${chosen.value}${chosen.isDir ? "" : " "}`;
      const before = this.input.slice(0, mention.start);
      const after = this.input.slice(this.cursor);
      this.input = before + insert + after;
      this.cursor = before.length + insert.length;
      this.hideSuggestions = false;
      this.selectedSuggestionIndex = 0;
      this.scheduleRender();
      return;
    }

    this.input = chosen.value;
    this.cursor = this.input.length;
    this.hideSuggestions = false;
    this.selectedSuggestionIndex = 0;
    this.scheduleRender();
  }

  private handleEnter(): void {
    const suggestions = this.getActiveSuggestions();
    if (suggestions && suggestions.items.length > 0) {
      const chosen = suggestions.items[this.selectedSuggestionIndex % suggestions.items.length];
      if (chosen) {
        if (suggestions.type === "file") {
          const mention = this.getActiveMention();
          if (mention) {
            const insert = `@${chosen.value}${chosen.isDir ? "" : " "}`;
            const before = this.input.slice(0, mention.start);
            const after = this.input.slice(this.cursor);
            this.input = before + insert + after;
            this.cursor = before.length + insert.length;
            this.hideSuggestions = false;
            this.selectedSuggestionIndex = 0;
            this.scheduleRender();
            return;
          }
        } else if (this.input.startsWith("/") && this.input.trim() !== chosen.value.trim()) {
          const cmd = SLASH_COMMANDS.find((c) => c.name === chosen.value.trim());
          if (cmd) {
            this.input = chosen.value;
            this.cursor = this.input.length;
            this.scheduleRender();
            return;
          }
        }
      }
    }
    this.submitInput();
  }

  private handleEscape(seq: string): void {
    const suggestions = this.getActiveSuggestions();
    // Kitty protocol may report functional keys as CSI 1;1A / 1;1H etc.
    let key = seq;
    const csi = /^\x1b\[([0-9;]*)([A-Za-z~])$/.exec(seq);
    if (csi) {
      const params = csi[1].replace(/^1(?:;1)?$/, "");
      if (params === "" && "ABCDHF".includes(csi[2])) key = `\x1b[${csi[2]}`;
    }
    switch (key) {
      case "\x1b[A":
        if (suggestions && suggestions.items.length > 0) {
          this.selectedSuggestionIndex =
            (this.selectedSuggestionIndex - 1 + suggestions.items.length) %
            suggestions.items.length;
          break;
        }
        if (this.moveCursorVertical(-1)) break;
        if (this.commandHistory.length) {
          this.historyIndex = Math.max(0, this.historyIndex - 1);
          this.input = this.commandHistory[this.historyIndex] ?? "";
          this.cursor = this.input.length;
        }
        break;
      case "\x1b[B":
        if (suggestions && suggestions.items.length > 0) {
          this.selectedSuggestionIndex =
            (this.selectedSuggestionIndex + 1) % suggestions.items.length;
          break;
        }
        if (this.moveCursorVertical(1)) break;
        this.historyIndex = Math.min(this.commandHistory.length, this.historyIndex + 1);
        this.input = this.commandHistory[this.historyIndex] ?? "";
        this.cursor = this.input.length;
        break;
      case "\x1b[C":
        this.cursor = Math.min(this.input.length, this.cursor + 1);
        break;
      case "\x1b[D":
        this.cursor = Math.max(0, this.cursor - 1);
        break;
      case "\x1b[H":
      case "\x1b[1~":
        this.cursor = 0;
        break;
      case "\x1b[F":
      case "\x1b[4~":
        this.cursor = this.input.length;
        break;
      case "\x1b[5~":
      case "\x1b[5;2~":
      case "\x1b[1;5A":
      case "\x1b[1;2A":
        this.scrollBy(5);
        break;
      case "\x1b[6~":
      case "\x1b[6;2~":
      case "\x1b[1;5B":
      case "\x1b[1;2B":
        this.scrollBy(-5);
        break;
      case "\x1b[Z":
        this.hint = `Active agent: ${this.sessions[0] ?? "codefixer"} (default)`;
        break;
    }
  }

  private handleInputKey(s: string, allowSubmit = true): void {
    let i = 0;
    while (i < s.length) {
      const ch = s[i];

      if (ch === "\x1b") {
        const rest = s.slice(i);
        // Common Shift+Enter encodings used by terminal keybindings and xterm
        // modifyOtherKeys. Kitty protocol sequences are decoded in onData().
        const newlineSequence = ["\x1b\r", "\x1b\n", "\x1b[13;2~", "\x1b[27;2;13~"].find((seq) =>
          rest.startsWith(seq),
        );
        if (newlineSequence) {
          this.insertNewline();
          i += newlineSequence.length;
          continue;
        }

        const match = /^\x1b\[[0-9;?<>]*[A-Za-z~]/.exec(rest);
        if (match) {
          this.handleEscape(match[0]);
          i += match[0].length;
          continue;
        }
        if (this.getActiveSuggestions()) {
          this.hideSuggestions = true;
          this.scheduleRender();
          i++;
          continue;
        }
        i++;
        continue;
      }

      if (ch === "\t") {
        this.acceptSuggestion();
        i++;
        continue;
      }

      if (ch === "\r") {
        if (allowSubmit) {
          this.handleEnter();
        } else {
          // Draft while the agent runs: never submit, just add a line.
          this.insertNewline();
          this.hint = "Agent is running — Enter adds a line. Press Esc twice to interrupt.";
        }
      } else if (ch === "\n") {
        // Shift+Enter / Ctrl+J inserts a new line instead of submitting.
        this.insertNewline();
      } else if (ch === "\x03" || ch === "\x04") {
        if (!allowSubmit && this.busy) this.triggerInterrupt();
        else this.handleInterrupt();
      } else if (ch === "\x7f" || ch === "\x08") {
        this.deleteBackward();
      } else if (ch === "\x15") {
        this.clearInput();
      } else if (ch === "\x0b") {
        this.killToEndOfLine();
      } else if (ch === "\x01") {
        this.cursor = 0;
      } else if (ch === "\x05") {
        this.cursor = this.input.length;
      } else if (ch === "\x10") {
        this.hint = "Commands: /messages /history /undo /revert file <path> /help";
      } else if (ch >= " ") {
        this.insertText(ch);
      }
      i++;
    }
    this.scheduleRender();
  }

  private finishConfirm(result: boolean): void {
    const resolve = this.pendingConfirm;
    this.pendingConfirm = null;
    this.print(
      paint(result ? "✓ Allowed" : "✗ Cancelled", result ? colors.green : colors.red, BOLD),
    );
    resolve?.(result);
  }

  private handleConfirmKey(s: string): void {
    const destructive = this.confirmText.startsWith("Type");
    let i = 0;
    while (i < s.length) {
      const ch = s[i];

      if (ch === "\r" || ch === "\n") {
        if (destructive) {
          const resolve = this.pendingConfirm;
          const ok = this.confirmInput.trim() === "yes-really";
          this.pendingConfirm = null;
          this.confirmInput = "";
          this.print(paint(ok ? "✓ Confirmed" : "✗ Aborted", ok ? colors.green : colors.red, BOLD));
          resolve?.(ok);
        } else {
          this.finishConfirm(false);
        }
        i++;
        continue;
      }

      if (destructive) {
        if (ch === "\x7f" || ch === "\x08") {
          this.confirmInput = this.confirmInput.slice(0, -1);
        } else if (ch >= " ") {
          this.confirmInput += ch;
        }
      } else {
        const lower = ch.toLowerCase();
        if (lower === "y") {
          this.finishConfirm(true);
          break;
        }
        if (lower === "n" || ch === "\x03") {
          this.finishConfirm(false);
          break;
        }
      }
      i++;
    }
    this.scheduleRender();
  }

  private finishChoice(choice: ApprovalChoice): void {
    const resolve = this.pendingChoice;
    this.pendingChoice = null;
    this.choiceInput = "";
    this.choiceDestructive = false;
    const label = choice === "yes" ? "✓ Allowed" : choice === "skip" ? "⏭ Skipped" : "✗ Denied";
    const color = choice === "yes" ? colors.green : choice === "skip" ? colors.orange : colors.red;
    this.print(paint(label, color, BOLD));
    resolve?.(choice);
  }

  private handleChoiceKey(s: string): void {
    let i = 0;
    while (i < s.length) {
      const ch = s[i];

      if (ch === "\r" || ch === "\n") {
        if (this.choiceDestructive) {
          const value = this.choiceInput.trim().toLowerCase();
          this.finishChoice(value === "yes-really" ? "yes" : value === "skip" ? "skip" : "no");
        } else {
          this.finishChoice("no");
        }
        i++;
        continue;
      }

      if (ch === "\x03" || ch === "\x1b") {
        this.finishChoice("no");
        break;
      }

      if (this.choiceDestructive) {
        if (ch === "\x7f" || ch === "\x08") {
          this.choiceInput = this.choiceInput.slice(0, -1);
        } else if (ch >= " ") {
          this.choiceInput += ch;
        }
      } else {
        const lower = ch.toLowerCase();
        if (lower === "y") {
          this.finishChoice("yes");
          break;
        }
        if (lower === "s") {
          this.finishChoice("skip");
          break;
        }
        if (lower === "n") {
          this.finishChoice("no");
          break;
        }
      }
      i++;
    }
    this.scheduleRender();
  }

  private onResize = (): void => {
    if (!this.active) return;
    this.paintScreen();
    this.scheduleRender();
  };

  private paintScreen(): void {
    process.stdout.write(CLEAR_SCREEN + HOME + RESET);
  }

  private scheduleRender(): void {
    if (this.renderScheduled || !this.active) return;
    this.renderScheduled = true;
    queueMicrotask(() => {
      this.renderScheduled = false;
      this.render();
    });
  }

  private render(): void {
    if (!this.active) return;
    const cols = Math.max(48, process.stdout.columns || 100);
    const rows = Math.max(16, process.stdout.rows || 30);
    const sidebarW = cols >= 96 ? 26 : 0;
    const mainW = cols - sidebarW;
    const out: string[] = [];

    const totalInputLines = Math.max(1, this.input.split("\n").length);
    const maxInputLines = Math.max(1, rows - 5);
    const visibleInputLines = Math.min(totalInputLines, maxInputLines);
    const cursorLine = this.getCursorLineInfo().line;
    const inputFirstLine =
      totalInputLines > visibleInputLines
        ? Math.min(
            Math.max(0, cursorLine - visibleInputLines + 1),
            totalInputLines - visibleInputLines,
          )
        : 0;
    const inputTop = rows - 3 - visibleInputLines;
    const displayInputLines = this.getInputDisplayLines();
    const suggestions = this.getActiveSuggestions();
    const hasSuggestions = Boolean(suggestions && suggestions.items.length > 0);
    const maxSuggestions = Math.min(6, Math.max(1, inputTop - 5));
    const visibleSuggestions =
      hasSuggestions && suggestions ? suggestions.items.slice(0, maxSuggestions) : [];
    const suggestionHeight = visibleSuggestions.length > 0 ? visibleSuggestions.length + 2 : 0;
    const suggestionTop = inputTop - suggestionHeight;
    const convVisibleLines = Math.max(
      1,
      (suggestionHeight > 0 && suggestionTop > 2 ? suggestionTop : inputTop) - 2,
    );

    const sidebarLines: string[] = [];
    if (sidebarW > 0) {
      sidebarLines.push(paint(" Sessions", colors.white, BOLD));
      for (let i = 0; i < this.sessions.length; i++) {
        const name = this.sessions[i];
        const isActive = i === 0;
        sidebarLines.push(
          (isActive ? paint("▸ ", colors.accent) : "  ") +
            paint(name, isActive ? colors.text : colors.dim, isActive ? BOLD : ""),
        );
      }
      sidebarLines.push(paint("─".repeat(sidebarW - 3), colors.dim));
      sidebarLines.push(paint(" Shortcuts", colors.white, BOLD));
      sidebarLines.push(paint("/help     ", colors.accent) + paint("commands", colors.dim));
      sidebarLines.push(paint("/model    ", colors.accent) + paint("switch model", colors.dim));
      sidebarLines.push(paint("/history  ", colors.accent) + paint("checkpoints", colors.dim));
      sidebarLines.push(paint("/undo     ", colors.accent) + paint("revert last", colors.dim));
      sidebarLines.push(paint("/messages ", colors.accent) + paint("turns", colors.dim));
      sidebarLines.push(paint("/turbo    ", colors.accent) + paint("auto-run", colors.dim));
      sidebarLines.push(paint("/review-command ", colors.accent) + paint("review", colors.dim));
      sidebarLines.push(paint("/clear    ", colors.accent) + paint("clean screen", colors.dim));
      sidebarLines.push(paint("─".repeat(sidebarW - 3), colors.dim));
      sidebarLines.push(paint(" Status", colors.white, BOLD));
      sidebarLines.push(
        paint("Mode: ", colors.dim) + paint(this.status.mode || "Build", colors.text),
      );
      if (this.status.provider) {
        sidebarLines.push(
          paint("Provider: ", colors.dim) + paint(this.status.provider, colors.green),
        );
      }
      if (this.status.branch) {
        sidebarLines.push(paint("Branch: ", colors.dim) + paint(this.status.branch, colors.text));
      }
      if (this.version) {
        sidebarLines.push(paint("─".repeat(sidebarW - 3), colors.dim));
        sidebarLines.push(paint("v" + this.version, colors.dim));
      }
    }

    for (let y = 1; y <= rows; y++) {
      let mainText: string;

      if (y === 1) {
        const badge = paint(" CODEFIXER ", colors.white, colors.accentBg, BOLD);
        const spinner = this.busy
          ? " " + paint(SPINNER[this.spinnerIndex] + " Thinking…", colors.accent, BOLD)
          : " " + paint("● Ready", colors.green);
        const left = " " + badge + spinner;
        const right =
          paint(
            this.busy ? "Esc×2 interrupt  ·  ↑↓ / wheel scroll" : "Ctrl+C exit  ·  /help",
            colors.dim,
          ) + " ";
        const space = Math.max(1, mainW - 1 - visualWidth(left) - visualWidth(right));
        mainText = left + " ".repeat(space) + right;
      } else if (suggestionHeight > 0 && y >= suggestionTop && y < inputTop) {
        const boxW = Math.max(20, mainW - 4);
        const title = suggestions?.title ?? " Suggestions ";
        if (y === suggestionTop) {
          const dashes = Math.max(0, boxW - 2 - visualWidth(title) - 2);
          mainText =
            "  " +
            paint("╭──" + title, colors.accent, BOLD) +
            paint("─".repeat(dashes) + "╮", colors.accent);
        } else if (y === inputTop - 1) {
          const hint = " [Tab / Enter to select · Esc to close] ";
          const dashes = Math.max(0, boxW - 2 - visualWidth(hint));
          mainText =
            "  " +
            paint("╰" + "─".repeat(dashes), colors.accent) +
            paint(hint, colors.dim) +
            paint("─╯", colors.accent);
        } else {
          const innerW = boxW - 4;
          const itemIdx = y - suggestionTop - 1;
          const item = visibleSuggestions[itemIdx];
          const isSelected = itemIdx === this.selectedSuggestionIndex % visibleSuggestions.length;

          const prefix = isSelected ? paint(" ▸ ", colors.accent, BOLD) : "   ";
          const label = isSelected
            ? paint(item.label, colors.white, BOLD)
            : paint(item.label, colors.accent);
          const labelLen = visualWidth(item.label);
          const padLen = Math.max(1, 28 - labelLen);
          const detail = paint(item.detail, isSelected ? colors.text : colors.dim);
          const itemContent = prefix + label + " ".repeat(padLen) + detail;

          mainText =
            "  " +
            paint("│", colors.accent) +
            " " +
            fit(itemContent, innerW) +
            " " +
            paint("│", colors.accent);
        }
      } else if (y >= 2 && y < (suggestionHeight > 0 ? suggestionTop : inputTop)) {
        const convIndex = y - 2;
        const isWelcome = this.transcript.length === 0;

        if (isWelcome) {
          if (convIndex < this.welcome.length) {
            const line = this.welcome[convIndex] ?? "";
            const textWidth = visualWidth(line);
            const padLeft = Math.max(2, Math.floor((mainW - 1 - textWidth) / 2));
            mainText = " ".repeat(padLeft) + line;
          } else {
            mainText = "";
          }
        } else {
          if (convIndex === convVisibleLines - 1 && this.scrollOffset > 0) {
            mainText =
              "  " +
              paint(
                `▲ Scrolled up (${this.scrollOffset} lines) — PageDown / wheel down to return`,
                colors.orange,
              );
          } else if (convIndex === convVisibleLines - 1 && this.hint) {
            mainText = "  " + paint(this.hint, colors.orange);
          } else {
            const total = this.transcript.length;
            const start = Math.max(0, total - convVisibleLines - this.scrollOffset);
            const lineIdx = start + convIndex;
            if (lineIdx >= 0 && lineIdx < total) {
              mainText = "  " + this.transcript[lineIdx];
            } else {
              mainText = "";
            }
          }
        }
      } else if (y === inputTop) {
        const boxW = Math.max(20, mainW - 4);
        const borderColor = this.busy ? colors.accent : colors.dim;
        mainText = "  " + paint("╭" + "─".repeat(boxW - 2) + "╮", borderColor);
      } else if (y > inputTop && y < inputTop + 1 + visibleInputLines) {
        const boxW = Math.max(20, mainW - 4);
        const borderColor = this.busy ? colors.accent : colors.dim;
        const isChoice = Boolean(this.pendingChoice);
        const isConfirm = Boolean(this.pendingConfirm);
        const isPrompt = isChoice || isConfirm;
        const lineIndex = y - inputTop - 1;
        const absoluteLine = inputFirstLine + lineIndex;

        const mark =
          absoluteLine === 0
            ? isPrompt
              ? paint(" ? ", colors.white, colors.orangeBg, BOLD)
              : paint(" ❯ ", colors.white, colors.accentBg, BOLD)
            : "   ";

        const innerW = Math.max(1, boxW - 8);

        let inputFormatted: string;
        if (isChoice) {
          const val = this.choiceText + (this.choiceInput ? " " + this.choiceInput : "");
          inputFormatted = absoluteLine === 0 ? paint(val, colors.orange, BOLD) : "";
        } else if (isConfirm) {
          const val = this.confirmText + (this.confirmInput ? " " + this.confirmInput : "");
          inputFormatted = absoluteLine === 0 ? paint(val, colors.orange, BOLD) : "";
        } else {
          inputFormatted = displayInputLines[absoluteLine] ?? "";
        }

        const fittedInput = fit(inputFormatted, innerW);
        mainText =
          "  " +
          paint("│", borderColor) +
          " " +
          mark +
          " " +
          fittedInput +
          " " +
          paint("│", borderColor);
      } else if (y === inputTop + 1 + visibleInputLines) {
        const boxW = Math.max(20, mainW - 4);
        const borderColor = this.busy ? colors.accent : colors.dim;
        mainText = "  " + paint("╰" + "─".repeat(boxW - 2) + "╯", borderColor);
      } else if (y === rows - 1) {
        const status = this.status;
        const modeBadge = paint(` ${status.mode} `, colors.white, colors.panel, BOLD);
        const providerText = status.provider
          ? paint(`● ${status.provider}`, colors.green) + " · "
          : "";
        const modelText = paint(status.model || "default", colors.text, BOLD);
        const left = "  " + modeBadge + " " + providerText + modelText;

        const branchPart = status.branch ? `⎇ ${status.branch}  ` : "";
        const cwdPart = status.cwd ? `📁 ${status.cwd}  ` : "";
        const shortcut = this.busy
          ? "Esc×2 interrupt · PgUp/PgDn scroll"
          : "↑/↓ history · PgUp/PgDn scroll";
        const right = paint(cwdPart + branchPart + shortcut, colors.dim) + " ";

        const space = Math.max(1, mainW - 1 - visualWidth(left) - visualWidth(right));
        mainText = left + " ".repeat(space) + right;
      } else {
        mainText = "";
      }

      const fittedMain = fit(mainText, mainW - 1);

      let sideText = "";
      if (sidebarW > 0) {
        const sideContent = sidebarLines[y - 1] ?? "";
        sideText = paint("│", colors.dim) + " " + fit(sideContent, sidebarW - 2);
      }

      out.push(`\x1b[${y};1H${fittedMain}${sideText}${CLEAR_TO_EOL}`);
    }

    process.stdout.write(out.join(""));
  }
}

let activeTui: Tui | null = null;

export function setActiveTui(tui: Tui | null): void {
  activeTui = tui;
}

export function getActiveTui(): Tui | null {
  return activeTui;
}
