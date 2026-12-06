import { z } from "zod";

export const maximumTerminalCastBytes = 8 * 1024 * 1024;
const maximumTerminalCastEvents = 50_000;
const maximumTerminalBufferLines = 2_000;

export const terminalCastHeaderSchema = z.object({
  version: z.literal(2),
  width: z.number().int().min(20).max(320),
  height: z.number().int().min(8).max(120),
  timestamp: z.number().int().nonnegative().optional(),
  duration: z.number().nonnegative().optional(),
  title: z.string().max(240).optional(),
  command: z.string().max(512).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export type TerminalCastHeader = z.infer<typeof terminalCastHeaderSchema>;

export interface TerminalCastEvent {
  readonly timeMs: number;
  readonly kind: "o" | "i" | "m";
  readonly data: string;
}

export interface ParsedTerminalCast {
  readonly header: TerminalCastHeader;
  readonly events: readonly TerminalCastEvent[];
  readonly durationMs: number;
}

export interface TerminalSpan {
  readonly text: string;
  readonly fg?: string | undefined;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
}

export interface TerminalLine {
  readonly spans: readonly TerminalSpan[];
  readonly plain: string;
}

const ANSI_COLORS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
] as const;

const ANSI_BRIGHT_COLORS = [
  "bright-black",
  "bright-red",
  "bright-green",
  "bright-yellow",
  "bright-blue",
  "bright-magenta",
  "bright-cyan",
  "bright-white",
] as const;

export function parseTerminalCast(raw: string): ParsedTerminalCast {
  if (raw.length > maximumTerminalCastBytes) {
    throw new Error("Terminal replay exceeds its size bound");
  }
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    throw new Error("Terminal replay is empty");
  }
  let parsedHeader: unknown;
  try {
    parsedHeader = JSON.parse(lines[0] ?? "");
  } catch {
    throw new Error("Terminal replay header is not valid JSON");
  }
  const header = terminalCastHeaderSchema.parse(parsedHeader);
  const events: TerminalCastEvent[] = [];
  let maxTimeMs = header.duration ? Math.round(header.duration * 1000) : 0;
  let lastTimeMs = 0;

  for (let index = 1; index < lines.length; index++) {
    if (events.length >= maximumTerminalCastEvents) {
      throw new Error("Terminal replay exceeds maximum event count");
    }
    let tuple: unknown;
    try {
      tuple = JSON.parse(lines[index] ?? "");
    } catch {
      throw new Error(`Terminal replay event ${index} is not valid JSON`);
    }
    if (!Array.isArray(tuple) || tuple.length < 3) {
      throw new Error(`Terminal replay event ${index} must be a [time, kind, data] tuple`);
    }
    const [seconds, kind, data] = tuple;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`Terminal replay event ${index} has an invalid timestamp`);
    }
    if (kind !== "o" && kind !== "i" && kind !== "m") {
      throw new Error(`Terminal replay event ${index} has an unsupported event type`);
    }
    if (typeof data !== "string") {
      throw new Error(`Terminal replay event ${index} payload must be a string`);
    }
    const timeMs = Math.max(lastTimeMs, Math.round(seconds * 1000));
    lastTimeMs = timeMs;
    if (timeMs > maxTimeMs) maxTimeMs = timeMs;
    events.push({ timeMs, kind, data });
  }

  return { header, events, durationMs: maxTimeMs };
}

export function encodeTerminalCast(
  header: TerminalCastHeader,
  events: readonly TerminalCastEvent[],
): string {
  const validHeader = terminalCastHeaderSchema.parse(header);
  const lines = [JSON.stringify(validHeader)];
  for (const event of events) {
    const seconds = Math.max(0, event.timeMs) / 1000;
    lines.push(JSON.stringify([Number(seconds.toFixed(3)), event.kind, event.data]));
  }
  return `${lines.join("\n")}\n`;
}

export function validateTerminalCastBytes(data: Uint8Array): ParsedTerminalCast {
  if (data.byteLength < 1 || data.byteLength > maximumTerminalCastBytes) {
    throw new Error("Terminal replay exceeds its size bound");
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  return parseTerminalCast(text);
}

interface SgrStyle {
  fg?: string | undefined;
  bg?: string | undefined;
  bold?: boolean | undefined;
  dim?: boolean | undefined;
  italic?: boolean | undefined;
  underline?: boolean | undefined;
}

function applySgrCodes(style: SgrStyle, codes: readonly number[]): SgrStyle {
  const next: SgrStyle = { ...style };
  const list = codes.length === 0 ? [0] : codes;
  for (let i = 0; i < list.length; i++) {
    const code = list[i] ?? 0;
    if (code === 0) {
      delete next.fg;
      delete next.bg;
      delete next.bold;
      delete next.dim;
      delete next.italic;
      delete next.underline;
    } else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) delete next.italic;
    else if (code === 24) delete next.underline;
    else if (code >= 30 && code <= 37) next.fg = ANSI_COLORS[code - 30];
    else if (code === 39) delete next.fg;
    else if (code >= 40 && code <= 47) next.bg = ANSI_COLORS[code - 40];
    else if (code === 49) delete next.bg;
    else if (code >= 90 && code <= 97) next.fg = ANSI_BRIGHT_COLORS[code - 90];
    else if (code >= 100 && code <= 107) next.bg = ANSI_BRIGHT_COLORS[code - 100];
    else if (code === 38 || code === 48) {
      const mode = list[i + 1];
      if (mode === 5 && list[i + 2] !== undefined) i += 2;
      else if (mode === 2 && list[i + 4] !== undefined) i += 4;
    }
  }
  return next;
}

function sameStyle(a: SgrStyle, b: SgrStyle): boolean {
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline
  );
}

interface StyledChar {
  ch: string;
  style: SgrStyle;
}

function finalizeLine(cells: readonly StyledChar[]): TerminalLine {
  const spans: TerminalSpan[] = [];
  let plain = "";
  for (const cell of cells) {
    plain += cell.ch;
    const prev = spans.at(-1);
    if (prev && sameStyle(prev, cell.style)) {
      spans[spans.length - 1] = { ...prev, text: prev.text + cell.ch };
    } else {
      spans.push({
        text: cell.ch,
        ...(cell.style.fg ? { fg: cell.style.fg } : {}),
        ...(cell.style.bg ? { bg: cell.style.bg } : {}),
        ...(cell.style.bold ? { bold: true } : {}),
        ...(cell.style.dim ? { dim: true } : {}),
        ...(cell.style.italic ? { italic: true } : {}),
        ...(cell.style.underline ? { underline: true } : {}),
      });
    }
  }
  return { spans, plain };
}

/**
 * Reconstructs visible ANSI-styled lines at `timeMs` from a parsed asciicast v2 stream.
 * Handles CR/LF, backspace, clear-screen (`\x1b[2J`), erase-to-EOL (`\x1b[K`), and SGR colors.
 */
export function terminalLinesAt(cast: ParsedTerminalCast, timeMs: number): TerminalLine[] {
  const lines: StyledChar[][] = [[]];
  let row = 0;
  let col = 0;
  let style: SgrStyle = {};

  const ensureRow = (target: number) => {
    while (lines.length <= target) lines.push([]);
    if (lines.length > maximumTerminalBufferLines) {
      const overflow = lines.length - maximumTerminalBufferLines;
      lines.splice(0, overflow);
      row = Math.max(0, row - overflow);
    }
  };

  for (const event of cast.events) {
    if (event.timeMs > timeMs) break;
    if (event.kind !== "o") continue;
    const text = event.data;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i] ?? "";
      if (ch === "\x1b") {
        const next = text[i + 1];
        if (next === "[") {
          let end = i + 2;
          while (end < text.length) {
            const code = text.charCodeAt(end);
            if (code >= 0x40 && code <= 0x7e) break;
            end++;
          }
          const final = text[end] ?? "";
          const paramsRaw = text.slice(i + 2, end);
          if (final === "m") {
            const nums = paramsRaw
              .split(";")
              .filter((part) => part.length > 0)
              .map((part) => Number.parseInt(part, 10))
              .filter((value) => Number.isFinite(value));
            style = applySgrCodes(style, nums);
          } else if (final === "J" && (paramsRaw === "2" || paramsRaw === "3")) {
            lines.length = 0;
            lines.push([]);
            row = 0;
            col = 0;
          } else if (final === "H" || final === "f") {
            if (!paramsRaw || paramsRaw === "1;1") {
              row = 0;
              col = 0;
            }
          } else if (final === "K") {
            const current = lines[row];
            if (current && (!paramsRaw || paramsRaw === "0")) {
              current.length = Math.min(current.length, col);
            } else if (current && paramsRaw === "2") {
              current.length = 0;
              col = 0;
            }
          }
          i = end;
          continue;
        }
        if (next === "]") {
          let end = i + 2;
          while (end < text.length) {
            if (text[end] === "\x07") break;
            if (text[end] === "\x1b" && text[end + 1] === "\\") {
              end++;
              break;
            }
            end++;
          }
          i = end;
          continue;
        }
        continue;
      }
      if (ch === "\r") {
        col = 0;
        continue;
      }
      if (ch === "\n") {
        row += 1;
        col = 0;
        ensureRow(row);
        continue;
      }
      if (ch === "\b") {
        col = Math.max(0, col - 1);
        continue;
      }
      if (ch < " " && ch !== "\t") continue;
      const rendered = ch === "\t" ? "  " : ch;
      ensureRow(row);
      const current = lines[row];
      if (!current) continue;
      for (const piece of rendered) {
        while (current.length < col) {
          current.push({ ch: " ", style: {} });
        }
        current[col] = { ch: piece, style };
        col += 1;
      }
    }
  }

  return lines.map(finalizeLine);
}

/** Extracts a bounded plain-text snippet of the most recent non-empty terminal lines at `timeMs`. */
export function terminalExcerptAt(cast: ParsedTerminalCast, timeMs: number, maxLines = 4): string {
  const rendered = terminalLinesAt(cast, timeMs)
    .map((line) => line.plain.trimEnd())
    .filter((line) => line.trim().length > 0);
  const excerpt = rendered.slice(-maxLines).join("\n");
  return excerpt.length > 400 ? `${excerpt.slice(0, 397)}…` : excerpt;
}
