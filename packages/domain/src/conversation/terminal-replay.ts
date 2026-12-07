import { z } from "zod";

const maximumTerminalCastBytes = 8 * 1024 * 1024;
const maximumTerminalCastEvents = 50_000;
const maximumTerminalBufferLines = 2_000;

const terminalCastHeaderSchema = z.object({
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

interface TerminalSpan {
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
  return { timeMs, kind, data };
}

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

const SGR_ATTRIBUTE_HANDLERS: Record<number, (style: SgrStyle) => void> = {
  0: (next) => {
    delete next.fg;
    delete next.bg;
    delete next.bold;
    delete next.dim;
    delete next.italic;
    delete next.underline;
  },
  1: (next) => {
    next.bold = true;
  },
  2: (next) => {
    next.dim = true;
  },
  3: (next) => {
    next.italic = true;
  },
  4: (next) => {
    next.underline = true;
  },
  22: (next) => {
    delete next.bold;
    delete next.dim;
  },
  23: (next) => {
    delete next.italic;
  },
  24: (next) => {
    delete next.underline;
  },
  39: (next) => {
    delete next.fg;
  },
  49: (next) => {
    delete next.bg;
  },
};

function applySgrColorRange(next: SgrStyle, code: number): void {
  if (code >= 30 && code <= 37) next.fg = ANSI_COLORS[code - 30];
  else if (code >= 40 && code <= 47) next.bg = ANSI_COLORS[code - 40];
  else if (code >= 90 && code <= 97) next.fg = ANSI_BRIGHT_COLORS[code - 90];
  else if (code >= 100 && code <= 107) next.bg = ANSI_BRIGHT_COLORS[code - 100];
}

function extendedSgrSkip(list: readonly number[], index: number): number {
  const mode = list[index + 1];
  if (mode === 5 && list[index + 2] !== undefined) return 2;
  if (mode === 2 && list[index + 4] !== undefined) return 4;
  return 0;
}

function applySgrCodes(style: SgrStyle, codes: readonly number[]): SgrStyle {
  const next: SgrStyle = { ...style };
  const list = codes.length === 0 ? [0] : codes;
  for (let i = 0; i < list.length; i++) {
    const code = list[i] ?? 0;
    const handler = SGR_ATTRIBUTE_HANDLERS[code];
    if (handler) {
      handler(next);
    } else if (code === 38 || code === 48) {
      i += extendedSgrSkip(list, i);
    } else {
      applySgrColorRange(next, code);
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

function createTerminalSpan(text: string, style: SgrStyle): TerminalSpan {
  const span: {
    text: string;
    fg?: string;
    bg?: string;
    bold?: boolean;
    dim?: boolean;
    italic?: boolean;
    underline?: boolean;
  } = { text };
  if (style.fg) span.fg = style.fg;
  if (style.bg) span.bg = style.bg;
  if (style.bold) span.bold = true;
  if (style.dim) span.dim = true;
  if (style.italic) span.italic = true;
  if (style.underline) span.underline = true;
  return span;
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

function parseSgrParams(paramsRaw: string): number[] {
  return paramsRaw
    .split(";")
    .filter((part) => part.length > 0)
    .map((part) => Number.parseInt(part, 10))
    .filter((value) => Number.isFinite(value));
}

function applyCsiEraseLine(state: TerminalBufferState, paramsRaw: string): void {
  const current = state.lines[state.row];
  if (!current) return;
  if (!paramsRaw || paramsRaw === "0") {
    current.length = Math.min(current.length, state.col);
  } else if (paramsRaw === "2") {
    current.length = 0;
    state.col = 0;
  }
}

function applyCsiSequence(state: TerminalBufferState, final: string, paramsRaw: string): void {
  if (final === "m") {
    state.style = applySgrCodes(state.style, parseSgrParams(paramsRaw));
    return;
  }
  if (final === "J" && (paramsRaw === "2" || paramsRaw === "3")) {
    state.lines.length = 0;
    state.lines.push([]);
    state.row = 0;
    state.col = 0;
    return;
  }
  if ((final === "H" || final === "f") && (!paramsRaw || paramsRaw === "1;1")) {
    state.row = 0;
    state.col = 0;
    return;
  }
  if (final === "K") {
    applyCsiEraseLine(state, paramsRaw);
  }
}

function findCsiEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    if (code >= 0x40 && code <= 0x7e) break;
    end++;
  }
  return end;
}

function findOscEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length) {
    if (text[end] === "\x07") break;
    if (text[end] === "\x1b" && text[end + 1] === "\\") return end + 1;
    end++;
  }
  return end;
}

function consumeEscapeSequence(state: TerminalBufferState, text: string, start: number): number {
  const next = text[start + 1];
  if (next === "[") {
    const end = findCsiEnd(text, start + 2);
    applyCsiSequence(state, text[end] ?? "", text.slice(start + 2, end));
    return end;
  }
  if (next === "]") {
    return findOscEnd(text, start + 2);
  }
  return start;
}

function writeRenderedChars(state: TerminalBufferState, rendered: string): void {
  ensureBufferRow(state, state.row);
  const current = state.lines[state.row];
  if (!current) return;
  for (const piece of rendered) {
    while (current.length < state.col) {
      current.push({ ch: " ", style: {} });
    }
    current[state.col] = { ch: piece, style: state.style };
    state.col += 1;
  }
}

function processOutputText(state: TerminalBufferState, text: string): void {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (ch === "\x1b") {
      i = consumeEscapeSequence(state, text, i);
      continue;
    }
    if (ch === "\r") {
      state.col = 0;
      continue;
    }
    if (ch === "\n") {
      state.row += 1;
      state.col = 0;
      ensureBufferRow(state, state.row);
      continue;
    }
    if (ch === "\b") {
      state.col = Math.max(0, state.col - 1);
      continue;
    }
    if (ch < " " && ch !== "\t") continue;
    writeRenderedChars(state, ch === "\t" ? "  " : ch);
  }
}

/**
 * Reconstructs visible ANSI-styled lines at `timeMs` from a parsed asciicast v2 stream.
 * Handles CR/LF, backspace, clear-screen (`\x1b[2J`), erase-to-EOL (`\x1b[K`), and SGR colors.
 */
export function terminalLinesAt(cast: ParsedTerminalCast, timeMs: number): TerminalLine[] {
  const state: TerminalBufferState = {
    lines: [[]],
    row: 0,
    col: 0,
    style: {},
  };

  for (const event of cast.events) {
    if (event.timeMs > timeMs) break;
    if (event.kind !== "o") continue;
    processOutputText(state, event.data);
  }

  return state.lines.map(finalizeLine);
}

/** Extracts a bounded plain-text snippet of the most recent non-empty terminal lines at `timeMs`. */
export function terminalExcerptAt(cast: ParsedTerminalCast, timeMs: number, maxLines = 4): string {
  const rendered = terminalLinesAt(cast, timeMs)
    .map((line) => line.plain.trimEnd())
    .filter((line) => line.trim().length > 0);
  const excerpt = rendered.slice(-maxLines).join("\n");
  return excerpt.length > 400 ? `${excerpt.slice(0, 397)}…` : excerpt;
}
