import { nonNegInt } from "./schema-primitives";
import { z } from "zod";

const maximumTerminalCastBytes = 8 * 1024 * 1024;

const maximumTerminalCastEvents = 50_000;

const maximumTerminalBufferLines = 2_000;

const terminalCastHeaderSchema = z.object({
  version: z.literal(2),
  width: z.int().min(20).max(320),
  height: z.int().min(8).max(120),
  timestamp: nonNegInt.optional(),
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

interface SgrStyle {
  fg?: string | undefined;
  bg?: string | undefined;
  bold?: boolean | undefined;
  dim?: boolean | undefined;
  italic?: boolean | undefined;
  underline?: boolean | undefined;
}

interface TerminalSpan extends Readonly<SgrStyle> {
  readonly text: string;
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

const ANSI_BRIGHT_COLORS = ANSI_COLORS.map((color) => `bright-${color}`);

function parseTerminalCastEvent(
  line: string,
  index: number,
  lastTimeMs: number,
): TerminalCastEvent {
  let tuple: unknown;
  try {
    tuple = JSON.parse(line);
  } catch {
    throw new Error(`Terminal replay event ${index} is not valid JSON`);
  }
  if (!Array.isArray(tuple) || tuple.length < 3)
    throw new Error(`Terminal replay event ${index} must be a [time, kind, data] tuple`);
  const [seconds, kind, data] = tuple;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0)
    throw new Error(`Terminal replay event ${index} has an invalid timestamp`);
  if (kind !== "o" && kind !== "i" && kind !== "m")
    throw new Error(`Terminal replay event ${index} has an unsupported event type`);
  if (typeof data !== "string")
    throw new Error(`Terminal replay event ${index} payload must be a string`);
  return { timeMs: Math.max(lastTimeMs, Math.round(seconds * 1000)), kind, data };
}

export function parseTerminalCast(raw: string): ParsedTerminalCast {
  if (raw.length > maximumTerminalCastBytes)
    throw new Error("Terminal replay exceeds its size bound");
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw new Error("Terminal replay is empty");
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
    if (events.length >= maximumTerminalCastEvents)
      throw new Error("Terminal replay exceeds maximum event count");
    const event = parseTerminalCastEvent(lines[index] ?? "", index, lastTimeMs);
    lastTimeMs = event.timeMs;
    if (event.timeMs > maxTimeMs) maxTimeMs = event.timeMs;
    events.push(event);
  }
  return { header, events, durationMs: maxTimeMs };
}

export function encodeTerminalCast(
  header: TerminalCastHeader,
  events: readonly TerminalCastEvent[],
): string {
  const lines = [JSON.stringify(terminalCastHeaderSchema.parse(header))];
  for (const event of events) {
    const seconds = Math.max(0, event.timeMs) / 1000;
    lines.push(JSON.stringify([Number(seconds.toFixed(3)), event.kind, event.data]));
  }
  return `${lines.join("\n")}\n`;
}

export function validateTerminalCastBytes(data: Uint8Array): ParsedTerminalCast {
  if (data.byteLength < 1 || data.byteLength > maximumTerminalCastBytes)
    throw new Error("Terminal replay exceeds its size bound");
  return parseTerminalCast(new TextDecoder("utf-8", { fatal: true }).decode(data));
}

const SGR_SET_FLAGS: Record<number, keyof SgrStyle> = {
  1: "bold",
  2: "dim",
  3: "italic",
  4: "underline",
};

const SGR_CLEAR_KEYS: Record<number, readonly (keyof SgrStyle)[]> = {
  0: ["fg", "bg", "bold", "dim", "italic", "underline"],
  22: ["bold", "dim"],
  23: ["italic"],
  24: ["underline"],
  39: ["fg"],
  49: ["bg"],
};

function applySgrColorRange(next: SgrStyle, code: number): void {
  if (code >= 30 && code <= 37) next.fg = ANSI_COLORS[code - 30];
  else if (code >= 40 && code <= 47) next.bg = ANSI_COLORS[code - 40];
  else if (code >= 90 && code <= 97) next.fg = ANSI_BRIGHT_COLORS[code - 90];
  else if (code >= 100 && code <= 107) next.bg = ANSI_BRIGHT_COLORS[code - 100];
}

function applySgrCodes(style: SgrStyle, codes: readonly number[]): SgrStyle {
  const next: SgrStyle = { ...style };
  const list = codes.length === 0 ? [0] : codes;
  for (let i = 0; i < list.length; i++) {
    const code = list[i] ?? 0;
    const setFlag = SGR_SET_FLAGS[code];
    const clearKeys = SGR_CLEAR_KEYS[code];
    if (setFlag) {
      (next as Record<string, boolean>)[setFlag] = true;
    } else if (clearKeys) {
      for (const key of clearKeys) delete next[key];
    } else if (code === 38 || code === 48) {
      const mode = list[i + 1];
      i +=
        mode === 5 && list[i + 2] !== undefined
          ? 2
          : mode === 2 && list[i + 4] !== undefined
            ? 4
            : 0;
    } else {
      applySgrColorRange(next, code);
    }
  }
  return next;
}

const STYLE_KEYS = ["fg", "bg", "bold", "dim", "italic", "underline"] as const;

const sameStyle = (a: SgrStyle, b: SgrStyle) => STYLE_KEYS.every((k) => a[k] === b[k]);

interface StyledChar {
  ch: string;
  style: SgrStyle;
}

function createTerminalSpan(text: string, style: SgrStyle): TerminalSpan {
  const span: Record<string, unknown> = { text };
  for (const key of STYLE_KEYS) {
    if (style[key]) span[key] = style[key];
  }
  return span as unknown as TerminalSpan;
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
      spans.push(createTerminalSpan(cell.ch, cell.style));
    }
  }
  return { spans, plain };
}

interface TerminalBufferState {
  lines: StyledChar[][];
  row: number;
  col: number;
  style: SgrStyle;
}

function ensureBufferRow(state: TerminalBufferState, target: number): void {
  while (state.lines.length <= target) state.lines.push([]);
  if (state.lines.length > maximumTerminalBufferLines) {
    const overflow = state.lines.length - maximumTerminalBufferLines;
    state.lines.splice(0, overflow);
    state.row = Math.max(0, state.row - overflow);
  }
}

function applyCsiSequence(state: TerminalBufferState, final: string, paramsRaw: string): void {
  if (final === "m") {
    const params = paramsRaw
      .split(";")
      .filter((part) => part.length > 0)
      .map((part) => Number.parseInt(part, 10))
      .filter(Number.isFinite);
    state.style = applySgrCodes(state.style, params);
  } else if (final === "J" && (paramsRaw === "2" || paramsRaw === "3")) {
    state.lines.length = 0;
    state.lines.push([]);
    state.row = state.col = 0;
  } else if ((final === "H" || final === "f") && (!paramsRaw || paramsRaw === "1;1")) {
    state.row = state.col = 0;
  } else if (final === "K") {
    const current = state.lines[state.row];
    if (!current) return;
    if (!paramsRaw || paramsRaw === "0") current.length = Math.min(current.length, state.col);
    else if (paramsRaw === "2") {
      current.length = 0;
      state.col = 0;
    }
  }
}

function consumeEscapeSequence(state: TerminalBufferState, text: string, start: number): number {
  const next = text[start + 1];
  if (next === "[") {
    let end = start + 2;
    while (end < text.length && (text.charCodeAt(end) < 0x40 || text.charCodeAt(end) > 0x7e)) end++;
    applyCsiSequence(state, text[end] ?? "", text.slice(start + 2, end));
    return end;
  }
  if (next === "]") {
    let end = start + 2;
    while (end < text.length) {
      if (text[end] === "\x07") break;
      if (text[end] === "\x1b" && text[end + 1] === "\\") return end + 1;
      end++;
    }
    return end;
  }
  return start;
}

function writeRenderedChars(state: TerminalBufferState, rendered: string): void {
  ensureBufferRow(state, state.row);
  const current = state.lines[state.row];
  if (!current) return;
  for (const piece of rendered) {
    while (current.length < state.col) current.push({ ch: " ", style: {} });
    current[state.col] = { ch: piece, style: state.style };
    state.col += 1;
  }
}

function processOutputText(state: TerminalBufferState, text: string): void {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "\x1b") i = consumeEscapeSequence(state, text, i);
    else if (ch === "\r") state.col = 0;
    else if (ch === "\n") {
      state.row += 1;
      state.col = 0;
      ensureBufferRow(state, state.row);
    } else if (ch === "\b") state.col = Math.max(0, state.col - 1);
    else if (ch >= " " || ch === "\t") writeRenderedChars(state, ch === "\t" ? "  " : ch);
  }
}

/**
 * Reconstructs visible ANSI-styled lines at `timeMs` from a parsed asciicast v2 stream.
 * Handles CR/LF, backspace, clear-screen (`\x1b[2J`), erase-to-EOL (`\x1b[K`), and SGR colors.
 */
export function terminalLinesAt(cast: ParsedTerminalCast, timeMs: number): TerminalLine[] {
  const state: TerminalBufferState = { lines: [[]], row: 0, col: 0, style: {} };
  for (const event of cast.events) {
    if (event.timeMs > timeMs) break;
    if (event.kind === "o") processOutputText(state, event.data);
  }
  return state.lines.map(finalizeLine);
}

/** Extracts a bounded plain-text snippet of the most recent non-empty terminal lines at `timeMs`. */
export function terminalExcerptAt(cast: ParsedTerminalCast, timeMs: number, maxLines = 4): string {
  const excerpt = terminalLinesAt(cast, timeMs)
    .map((line) => line.plain.trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(-maxLines)
    .join("\n");
  return excerpt.length > 400 ? `${excerpt.slice(0, 397)}…` : excerpt;
}
