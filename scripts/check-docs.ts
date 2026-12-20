import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const generated = new Set(
  ".kabiro .git .output .tanstack node_modules dist coverage playwright-report src-gen test-results".split(
    " ",
  ),
);
const allowedRootDocs = new Set(
  "README.md AGENTS.md SECURITY.md CHANGELOG.md CODE_OF_CONDUCT.md CONTRIBUTING.md GOVERNANCE.md".split(
    " ",
  ),
);
const isExt = (s: string) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(s);
const ok = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(msg);
};
const decode = (v: string, ctx: string) => {
  try {
    return decodeURIComponent(v);
  } catch {
    throw new Error(`${ctx}: malformed percent-encoding in ${v}`);
  }
};

function docs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = resolve(dir, e.name);
    if (e.isDirectory()) return generated.has(e.name) ? [] : docs(p);
    return e.isFile() && e.name.endsWith(".md") ? [p] : [];
  });
}

function stripCode(doc: string) {
  const kept: string[] = [];
  let fence: { ch: string; len: number } | undefined;
  for (const line of doc.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (m && !fence) {
      fence = { ch: m[0] ?? "`", len: m.length };
      continue;
    }
    if (
      m &&
      fence &&
      m[0] === fence.ch &&
      m.length >= fence.len &&
      /^\s*(`{3,}|~{3,})\s*$/.test(line)
    ) {
      fence = undefined;
      continue;
    }
    if (!fence) kept.push(line.replace(/`[^`\n]+`/g, ""));
  }
  return { text: kept.join("\n"), balanced: !fence };
}

function headings(doc: string) {
  const used = new Map<string, number>();
  const out = new Set<string>();
  for (const [, h = ""] of stripCode(doc).text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = h
      .trim()
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

const root = resolve(import.meta.dir, "..");
const paths = docs(root).sort();
ok(paths.length > 0, "No Markdown documents found");
let links = 0;

for (const path of paths) {
  const name = relative(root, path);
  const { text, balanced } = stripCode(readFileSync(path, "utf8"));
  ok(balanced, `${name}: unbalanced fences`);
  for (const [, attr, raw = ""] of text.matchAll(/\b(src|srcset)="([^"]+)"/g))
    for (const a of attr === "srcset"
      ? raw.split(",").map((e) => e.trim().split(/\s+/)[0] ?? "")
      : [raw])
      if (a && !isExt(a))
        ok(existsSync(resolve(dirname(path), decode(a, name))), `${name}: missing image ${a}`);

  const targets = [
    ...[...text.matchAll(/\]\(([^)\n]+)\)/g)].map(([, r = ""]) =>
      r
        .trim()
        .replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "")
        .replace(/^<|>$/g, ""),
    ),
    ...[...text.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)].map(([, r = ""]) => r.replace(/^<|>$/g, "")),
  ];
  for (const t of targets) {
    if (!t || isExt(t)) continue;
    const [noHash = "", frag = ""] = t.split("#");
    const file = noHash.split("?")[0] ?? "";
    const dest = file ? resolve(dirname(path), decode(file, name)) : path;
    ok(existsSync(dest), `${name}: missing ${t}`);
    if (t.includes("#")) {
      ok(frag.length > 0, `${name}: empty anchor fragment in ${t}`);
      ok(
        statSync(dest).isFile() && headings(readFileSync(dest, "utf8")).has(decode(frag, name)),
        `${name}: missing anchor ${t}`,
      );
    }
    links++;
  }
}

for (const exp of allowedRootDocs) ok(paths.includes(resolve(root, exp)), `Missing ${exp}`);
for (const p of paths) {
  const rel = relative(root, p);
  if (!rel.includes("/") && !allowedRootDocs.has(rel))
    throw new Error(`Unexpected root Markdown file: ${rel}`);
}

const wfDir = resolve(root, ".github/workflows");
const workflows = existsSync(wfDir)
  ? readdirSync(wfDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.ya?ml$/.test(e.name))
      .map((e) => resolve(wfDir, e.name))
      .sort()
  : [];
let workflowPaths = 0;
const wfRe =
  /(?:^|[\s"'=(:]|\$PWD\/|\.\/)((?:\.github\/workflows|scripts|test|deploy|services|templates)\/[A-Za-z0-9._/${}-]+)(?=$|[\s"'():,;])/g;
for (const file of workflows) {
  const rel = relative(root, file);
  readFileSync(file, "utf8")
    .split(/\r?\n/)
    .forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const [, c] of line.matchAll(wfRe))
        if (c && !c.includes("$") && !c.includes("*")) {
          ok(existsSync(resolve(root, c)), `${rel}:${i + 1}: missing referenced path ${c}`);
          workflowPaths++;
        }
    });
}
console.log({
  documents: paths.length,
  links,
  workflows: workflows.length,
  workflowPaths,
  result: "passed",
});
