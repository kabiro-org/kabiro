import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const generated = new Set([
  ".kabiro",
  ".git",
  ".output",
  ".tanstack",
  "node_modules",
  "dist",
  "coverage",
  "playwright-report",
  "src-gen",
  "test-results",
]);

function requireValid(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

function documents(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return generated.has(entry.name) ? [] : documents(path);
    return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
  });
}

function stripCode(document: string) {
  const lines = document.split(/\r?\n/);
  const kept: string[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (match?.[1]) {
      const marker = match[1];
      if (!fence) {
        fence = { char: marker[0] ?? "`", length: marker.length };
        continue;
      }
      if (
        marker[0] === fence.char &&
        marker.length >= fence.length &&
        /^\s*(`{3,}|~{3,})\s*$/.test(line)
      ) {
        fence = undefined;
        continue;
      }
    }
    if (!fence) kept.push(line.replace(/`[^`\n]+`/g, ""));
  }
  return { text: kept.join("\n"), balanced: fence === undefined };
}

function headings(document: string) {
  const { text } = stripCode(document);
  const used = new Map<string, number>();
  const result = new Set<string>();
  for (const [, heading] of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = (heading ?? "")
      .trim()
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    result.add(count ? `${base}-${count}` : base);
  }
  return result;
}

function safeDecode(value: string, context: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`${context}: malformed percent-encoding in ${value}`);
  }
}

function workflowFiles(root: string): string[] {
  const dir = resolve(root, ".github/workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => resolve(dir, entry.name))
    .sort();
}

function checkWorkflowPaths(root: string) {
  const files = workflowFiles(root);
  let checked = 0;
  const pathPattern =
    /(?:^|[\s"'=(:]|\$PWD\/|\.\/)((?:\.github\/workflows|scripts|test|deploy|services|templates)\/[A-Za-z0-9._/${}-]+)(?=$|[\s"'():,;])/g;
  for (const file of files) {
    const rel = relative(root, file);
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (/^\s*#/.test(line)) continue;
      for (const match of line.matchAll(pathPattern)) {
        const candidate = match[1];
        if (!candidate || candidate.includes("$") || candidate.includes("*")) continue;
        requireValid(
          existsSync(resolve(root, candidate)),
          `${rel}:${i + 1}: missing referenced repository path ${candidate}`,
        );
        checked += 1;
      }
    }
  }
  return { workflows: files.length, workflowPaths: checked };
}

const root = resolve(import.meta.dir, "..");
const paths = documents(root).sort();
requireValid(paths.length > 0, "No Markdown documents found");
let links = 0;
for (const path of paths) {
  const name = relative(root, path);
  const document = readFileSync(path, "utf8");
  const stripped = stripCode(document);
  requireValid(stripped.balanced, `${name}: unbalanced fences`);
  for (const [, attr, rawAsset] of stripped.text.matchAll(/\b(src|srcset)="([^"]+)"/g)) {
    const candidates =
      attr === "srcset"
        ? (rawAsset ?? "").split(",").map((entry) => entry.trim().split(/\s+/)[0] ?? "")
        : [rawAsset ?? ""];
    for (const asset of candidates) {
      if (!asset || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(asset)) continue;
      requireValid(
        existsSync(resolve(dirname(path), safeDecode(asset, name))),
        `${name}: missing image ${asset}`,
      );
    }
  }
  const linkTargets: string[] = [];
  for (const [, raw] of stripped.text.matchAll(/\]\(([^)\n]+)\)/g)) {
    const cleaned = (raw ?? "").trim().replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "");
    linkTargets.push(cleaned.replace(/^<|>$/g, ""));
  }
  for (const [, raw] of stripped.text.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)) {
    if (raw) linkTargets.push(raw.replace(/^<|>$/g, ""));
  }
  for (const target of linkTargets) {
    if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
    const hasHash = target.includes("#");
    const [withoutHash, fragment = ""] = target.split("#");
    const file = (withoutHash ?? "").split("?")[0] ?? "";
    const destination = file ? resolve(dirname(path), safeDecode(file, name)) : path;
    requireValid(existsSync(destination), `${name}: missing ${target}`);
    if (hasHash) {
      requireValid(fragment.length > 0, `${name}: empty anchor fragment in ${target}`);
      requireValid(
        statSync(destination).isFile() &&
          headings(readFileSync(destination, "utf8")).has(safeDecode(fragment, name)),
        `${name}: missing anchor ${target}`,
      );
    }
    links += 1;
  }
}
const allowedRootDocs = new Set([
  "README.md",
  "AGENTS.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "GOVERNANCE.md",
]);
for (const expected of allowedRootDocs)
  requireValid(paths.includes(resolve(root, expected)), `Missing ${expected}`);
for (const path of paths) {
  const rel = relative(root, path);
  if (!rel.includes("/") && !allowedRootDocs.has(rel)) {
    throw new Error(`Unexpected root Markdown file (update existing doc owners instead): ${rel}`);
  }
}
const workflowStats = checkWorkflowPaths(root);
console.log({ documents: paths.length, links, ...workflowStats, result: "passed" });
