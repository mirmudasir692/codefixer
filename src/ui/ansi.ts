export const ESC = "\x1b[";

export const RESET = `${ESC}0m`;
export const BOLD = `${ESC}1m`;
export const DIM = `${ESC}2m`;
export const REVERSE = `${ESC}7m`;
export const NO_REVERSE = `${ESC}27m`;
export const HIDE_CURSOR = `${ESC}?25l`;
export const SHOW_CURSOR = `${ESC}?25h`;
export const ALT_SCREEN_ON = `${ESC}?1049h`;
export const ALT_SCREEN_OFF = `${ESC}?1049l`;
// Kitty keyboard protocol: push flag 1 (disambiguate escape codes) so
// modified keys such as Shift+Enter can be told apart from plain Enter.
export const KITTY_KEYBOARD_ON = `${ESC}>1u`;
export const KITTY_KEYBOARD_OFF = `${ESC}<u`;
// Bracketed paste: terminals wrap pasted text in markers so embedded
// newlines can be inserted literally instead of submitting the prompt.
export const BRACKETED_PASTE_ON = `${ESC}?2004h`;
export const BRACKETED_PASTE_OFF = `${ESC}?2004l`;
export const BRACKETED_PASTE_START = `${ESC}200~`;
export const BRACKETED_PASTE_END = `${ESC}201~`;
// Mouse reporting: enables wheel scrolling of the transcript. SGR mode
// (1006) is used so coordinates/buttons are unambiguous.
export const MOUSE_ON = `${ESC}?1000h${ESC}?1006h`;
export const MOUSE_OFF = `${ESC}?1000l${ESC}?1006l`;
export const CLEAR_SCREEN = `${ESC}2J`;
export const CLEAR_LINE = `${ESC}2K`;
export const CLEAR_TO_EOL = `${ESC}K`;
export const HOME = `${ESC}H`;

export function fg(r: number, g: number, b: number): string {
  return `${ESC}38;2;${r};${g};${b}m`;
}

export function bg(r: number, g: number, b: number): string {
  return `${ESC}48;2;${r};${g};${b}m`;
}

export const colors = {
  bg: bg(13, 13, 15),
  panel: bg(28, 28, 33),
  text: fg(212, 212, 216),
  white: fg(242, 242, 247),
  dim: fg(112, 112, 122),
  accent: fg(78, 167, 252),
  accentBg: bg(35, 104, 180),
  green: fg(80, 200, 140),
  purple: fg(197, 134, 192),
  orange: fg(240, 175, 105),
  orangeBg: bg(180, 90, 20),
  red: fg(235, 110, 110),
  cyan: fg(100, 210, 255),
};

export function paint(text: string, ...styles: string[]): string {
  return `${styles.join("")}${text}${RESET}`;
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function visualWidth(text: string): number {
  return stripAnsi(text.replace(/\t/g, "  ")).length;
}

export function clip(text: string, width: number): string {
  if (width <= 0) return "";
  text = text.replace(/\t/g, "  ");
  if (visualWidth(text) <= width) return text;
  if (width <= 1) return paint("…", colors.dim);

  const maxVisible = width - 1;
  let out = "";
  let visible = 0;
  let i = 0;
  while (i < text.length && visible < maxVisible) {
    if (text[i] === "\x1b") {
      const match = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(text.slice(i));
      if (match) {
        out += match[0];
        i += match[0].length;
        continue;
      }
    }
    out += text[i];
    visible++;
    i++;
  }
  return out + paint("…", colors.dim);
}

export function pad(text: string, width: number): string {
  const diff = width - visualWidth(text);
  return diff > 0 ? text + " ".repeat(diff) : text;
}

export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  const clipped = clip(text, width);
  const diff = width - visualWidth(clipped);
  return diff > 0 ? clipped + " ".repeat(diff) : clipped;
}

export function wrapText(text: string, width: number): string[] {
  if (width <= 15) return [text];
  text = text.replace(/\t/g, "  ");
  if (visualWidth(text) <= width) return [text];

  const lines: string[] = [];
  const rawLines = text.split("\n");

  for (const rawLine of rawLines) {
    if (visualWidth(rawLine) <= width) {
      lines.push(rawLine);
      continue;
    }

    const ansiPrefix = /^(?:\x1b\[[0-9;?]*[ -/]*[@-~])*/.exec(rawLine)?.[0] ?? "";
    const rest = rawLine.slice(ansiPrefix.length);
    const plainRest = stripAnsi(rest);
    const indentMatch = /^(?:\s*[-*•]\s+|\s+)/.exec(plainRest);
    const visiblePrefix = indentMatch ? indentMatch[0] : "";
    // Slice the prefix by its visible length from `rest` (which starts after
    // any ANSI codes). Slicing `rawLine` directly by the plain-text prefix
    // length would cut into the escape sequence and print fragments such as
    // "38;2;78;167;252m" into the transcript.
    const body = rest.slice(visiblePrefix.length);
    const firstPrefix = ansiPrefix + visiblePrefix;
    const continuationPrefix = ansiPrefix + " ".repeat(visiblePrefix.length);

    const words = body.split(/\s+/).filter(Boolean);
    let currentLine = "";
    let currentPrefix = firstPrefix;

    for (const word of words) {
      const candidate = currentLine === "" ? `${currentPrefix}${word}` : `${currentLine} ${word}`;
      if (visualWidth(candidate) <= width) {
        currentLine = candidate;
      } else if (currentLine !== "") {
        lines.push(currentLine);
        currentPrefix = continuationPrefix;
        const next = `${currentPrefix}${word}`;
        if (visualWidth(next) <= width) {
          currentLine = next;
        } else {
          lines.push(clip(next, width));
          currentLine = "";
        }
      } else {
        lines.push(clip(candidate, width));
      }
    }
    if (currentLine !== "") {
      lines.push(currentLine);
    }
  }

  return lines;
}
