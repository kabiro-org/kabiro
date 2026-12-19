type DiffLineKind = "add" | "del" | "context" | "meta";

export type DiffLine = {
  readonly kind: DiffLineKind;
  readonly content: string;
  readonly oldLine?: number | undefined;
  readonly newLine?: number | undefined;
};

export type DiffHunk = {
  readonly header: string;
  readonly context: string;
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly DiffLine[];
};

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;

export function parseUnifiedPatch(patch: string): DiffHunk[] {
  if (!patch.trim()) return [];
  const rawLines = patch.split("\n");
  const hunks: DiffHunk[] = [];
  let current: {
    header: string;
    context: string;
    oldStart: number;
    newStart: number;
    lines: DiffLine[];
  } | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    if (i === rawLines.length - 1 && raw === "") continue;

    const match = HUNK_HEADER_RE.exec(raw);
    if (match) {
      oldLine = Number(match[1]);
      newLine = Number(match[2]);
      current = {
        header: raw,
        context: (match[3] ?? "").trim(),
        oldStart: oldLine,
        newStart: newLine,
        lines: [],
      };
      hunks.push(current);
      continue;
    }

    if (!current) {
      if (
        raw.startsWith("diff --git ") ||
        raw.startsWith("index ") ||
        raw.startsWith("--- ") ||
        raw.startsWith("+++ ") ||
        raw.startsWith("new file mode") ||
        raw.startsWith("deleted file mode") ||
        raw.startsWith("rename ") ||
        raw.startsWith("similarity ")
      ) {
        continue;
      }
      current = { header: "", context: "", oldStart: 1, newStart: 1, lines: [] };
      oldLine = 1;
      newLine = 1;
      hunks.push(current);
    }

    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", content: raw.slice(1), newLine: newLine++ });
    } else if (raw.startsWith("-")) {
      current.lines.push({ kind: "del", content: raw.slice(1), oldLine: oldLine++ });
    } else if (raw.startsWith("\\")) {
      current.lines.push({ kind: "meta", content: raw });
    } else {
      current.lines.push({
        kind: "context",
        content: raw.startsWith(" ") ? raw.slice(1) : raw,
        oldLine: oldLine++,
        newLine: newLine++,
      });
    }
  }

  return hunks;
}

export function formatCodeCommentBody(filename: string, text: string, line?: number): string {
  const ref = line ? `${filename}:L${line}` : filename;
  return `\`${ref}\`: ${text}`;
}

const EXTENSION_LANGUAGE: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  css: "css",
  scss: "css",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  py: "python",
  go: "go",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
};

export function codeLanguageForPath(filename: string): string | undefined {
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return undefined;
  return EXTENSION_LANGUAGE[base.slice(dot + 1).toLowerCase()];
}
