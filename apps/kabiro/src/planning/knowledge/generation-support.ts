import { Marked } from "marked";

const footer = /^(?:#{1,6}\s+)?sources\s*:?\s*$/im;
const fence = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/;

export function stripSourcesFooter(body: string) {
  const match = footer.exec(body);
  if (!match) return body;
  const rest = body.slice(match.index + match[0].length);
  return /^#{1,6}\s+\S/m.test(rest) ? body : body.slice(0, match.index).trimEnd();
}

export function unlinkUnavailableGuides(body: string, published: ReadonlySet<string>) {
  return body
    .split(fence)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(
            /\[([^\]\n]+)\]\(#wiki\/([a-z0-9]+(?:-[a-z0-9]+)*)\)/g,
            (link, text, slug) => (published.has(slug) ? link : text),
          ),
    )
    .join("");
}

const code = /`([^`\n]+)`/g;
const identifier =
  /[A-Za-z_][A-Za-z0-9_]*(?:[./:-][A-Za-z0-9_]+)+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Z][A-Z0-9_]{2,}/g;

export function factTokens(body: string): Set<string> {
  const tokens = new Set<string>();
  for (const m of body.matchAll(code)) if (m[1]) tokens.add(m[1].trim().toLowerCase());
  for (const m of body.matchAll(/\d+(?:[.,:]\d+)*/g)) tokens.add(m[0]);
  for (const m of body.matchAll(/https?:\/\/[^\s)>\]]+|#wiki\/[a-z0-9-]+/g))
    tokens.add(m[0].toLowerCase());
  for (const m of body.matchAll(identifier)) tokens.add(m[0].toLowerCase());
  return tokens;
}

export function wordingOnlyChange(input: {
  current: string;
  draft: string;
  cited: readonly string[];
  changedPaths: readonly string[];
}): boolean {
  if (input.cited.some((path) => input.changedPaths.includes(path))) return false;
  if (input.draft.length > input.current.length * 1.2) return false;
  const known = factTokens(input.current);
  for (const token of factTokens(input.draft)) if (!known.has(token)) return false;
  return true;
}

const SKIPPED_TOKENS = new Set(["code", "codespan", "html", "image"]);
const CHILD_KEYS = ["tokens", "items", "header", "rows"] as const;

function collectBareWikiIssues(
  text: string,
  titles: ReadonlyMap<string, string>,
  issues: Set<string>,
) {
  for (const match of text.matchAll(/#wiki\/([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w/-])/g)) {
    const slug = match[1];
    if (!slug) continue;
    const title = titles.get(slug);
    issues.add(
      title
        ? `Use the Markdown link [${title}](#wiki/${slug}) instead of the bare #wiki/${slug} reference.`
        : `Unavailable internal link ${slug}`,
    );
  }
}

export function wikiLinkIssues(
  body: string,
  pages: readonly { slug: string; title: string; state: string }[],
): string[] {
  const titles = new Map(pages.filter((p) => p.state === "active").map((p) => [p.slug, p.title]));
  const issues = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const token = value as Record<string, unknown>;
    if (token["type"] === "link") {
      const slug =
        typeof token["href"] === "string" && /^#wiki\/([a-z0-9-]+)$/.exec(token["href"])?.[1];
      if (slug && !titles.has(slug)) issues.add(`Unavailable internal link ${slug}`);
      return;
    }
    if (SKIPPED_TOKENS.has(String(token["type"]))) return;
    if (token["type"] === "text" && !token["tokens"] && typeof token["text"] === "string")
      collectBareWikiIssues(token["text"], titles, issues);
    for (const key of CHILD_KEYS) walk(token[key]);
  };
  walk(new Marked().lexer(body));
  return [...issues];
}

type SourceFile = { path: string; content: string };
type SourceExcerpt = {
  path: string;
  content: string;
  truncated?: true;
  totalLines?: number;
  nextStartLine?: number;
};

export function sourceExcerpt(file: SourceFile, maxChars: number, startLine = 1): SourceExcerpt {
  if (startLine <= 1 && file.content.length <= maxChars) return file;
  const lines = file.content.split("\n");
  if (maxChars <= 0)
    return {
      path: file.path,
      content: "",
      truncated: true,
      nextStartLine: Math.max(startLine, 1),
      totalLines: lines.length,
    };
  const selected: string[] = [];
  let length = 0;
  let index = Math.min(Math.max(startLine, 1) - 1, lines.length);
  for (; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const size = line.length + (selected.length ? 1 : 0);
    if (length + size > maxChars) break;
    selected.push(line);
    length += size;
  }
  if (!selected.length && index < lines.length) {
    selected.push((lines[index] ?? "").slice(0, maxChars));
    index++;
  }
  const more = index < lines.length;
  return {
    path: file.path,
    content: selected.join("\n"),
    ...(more ? { truncated: true as const, nextStartLine: index + 1 } : {}),
    ...(more || startLine > 1 ? { totalLines: lines.length } : {}),
  };
}

export function promptSources(
  files: Iterable<SourceFile>,
  limits: { perFile: number; total: number },
): SourceExcerpt[] {
  let remaining = limits.total;
  return [...files].map((file) => {
    if (remaining <= 0) return { path: file.path, content: "", truncated: true as const };
    const excerpt = sourceExcerpt(file, Math.min(limits.perFile, remaining));
    remaining -= excerpt.content.length;
    return excerpt;
  });
}

export function pageExcerpt(body: string, maxChars: number) {
  const text = body.trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

const genericReaderHeadings = new Set([
  "license",
  "licence",
  "lizenz",
  "contributing",
  "contents",
  "table of contents",
  "inhalt",
  "inhaltsverzeichnis",
  "changelog",
  "credits",
  "contact",
  "kontakt",
  "badges",
  "authors",
  "acknowledgements",
  "acknowledgments",
]);
const readmePattern = /(^|\/)readme(?:(?:\.[a-z]+)?\.mdx?)?$/i;
const documentationPattern = /^(?:docs?|documentation|dokumentation)\/.+\.mdx?$/i;
const skippedDocPattern =
  /(^|\/)(?:readme|index|changelog|license|licence|contributing|security)\.mdx?$/i;

export function documentedReaderAreas(
  inventory: ReadonlyArray<{ path: string }>,
  sources: ReadonlyArray<{ path: string; content: string }>,
): string[] {
  const areas = new Map<string, string>();
  for (const source of sources) {
    if (!readmePattern.test(source.path)) continue;
    let fenced = false;
    for (const line of source.content.split("\n")) {
      if (/^\s*```/.test(line)) fenced = !fenced;
      if (fenced) continue;
      const heading = /^#{2,3}\s+(.+?)\s*#*\s*$/
        .exec(line)?.[1]
        ?.replace(/[`*_[\]]/g, "")
        .trim();
      if (!heading || heading.length > 80 || genericReaderHeadings.has(heading.toLowerCase()))
        continue;
      areas.set(`readme:${heading.toLowerCase()}`, heading);
    }
  }
  for (const file of inventory) {
    if (!documentationPattern.test(file.path) || skippedDocPattern.test(file.path)) continue;
    areas.set(`doc:${file.path.toLowerCase()}`, file.path);
  }
  return [...areas.values()];
}

type InventoryFile = { path: string; size: number };
type Directory = { files: number; children: Map<string, Directory> };

const manifestPattern =
  /(^|\/)(package\.json|go\.mod|pyproject\.toml|cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|dockerfile|docker-compose\.ya?ml|astro\.config\.[mc]?[jt]s|vite\.config\.[mc]?[jt]s|next\.config\.[mc]?[jt]s|actor-template\.json|system\.json)$/i;
const documentPattern = /(?:\.mdx?|(?:^|\/)readme)$/i;

export function repositoryMap(
  files: readonly InventoryFile[],
  actorTemplatePath = ".kabiro/actor-template.json",
) {
  const root: Directory = { files: 0, children: new Map() };
  for (const file of files) {
    let node = root;
    node.files++;
    for (const part of file.path.split("/").slice(0, -1)) {
      let child = node.children.get(part);
      if (!child) {
        child = { files: 0, children: new Map() };
        node.children.set(part, child);
      }
      child.files++;
      node = child;
    }
  }
  const tree: string[] = [];
  const walk = (node: Directory, depth: number, prefix: string) => {
    const children = [...node.children.entries()].sort(
      (a, b) => b[1].files - a[1].files || a[0].localeCompare(b[0]),
    );
    for (const [name, child] of children) {
      if (tree.length >= 120) return;
      tree.push(`${prefix}${name}/ (${child.files} files)`);
      if (depth > 1) walk(child, depth - 1, `${prefix}  `);
    }
  };
  walk(root, 3, "");
  const nativePaths = [actorTemplatePath, ".kabiro/system.json"];
  const rank = (path: string) => {
    const idx = nativePaths.indexOf(path);
    return idx < 0 ? nativePaths.length : idx;
  };
  const byDepth = (a: InventoryFile, b: InventoryFile) =>
    a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path);
  return {
    files: root.files,
    note: "This is a map, not the file list. Use listDirectory and findFiles to discover paths, then readSource for the few files you need.",
    directories: tree,
    manifests: files
      .filter((f) => nativePaths.includes(f.path) || manifestPattern.test(f.path))
      .sort((a, b) => rank(a.path) - rank(b.path) || byDepth(a, b))
      .slice(0, 40)
      .map((f) => f.path),
    documents: files
      .filter((f) => documentPattern.test(f.path))
      .sort(byDepth)
      .slice(0, 30)
      .map((f) => f.path),
  };
}

export function listDirectory(
  files: readonly InventoryFile[],
  path: string,
  offset = 0,
  limit = 60,
) {
  const base = path.replace(/^\/+|\/+$/g, "");
  const prefix = base ? `${base}/` : "";
  const directories = new Map<string, number>();
  const direct: InventoryFile[] = [];
  for (const file of files) {
    if (!file.path.startsWith(prefix)) continue;
    const rest = file.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) direct.push(file);
    else directories.set(rest.slice(0, slash), (directories.get(rest.slice(0, slash)) ?? 0) + 1);
  }
  const entries = [
    ...[...directories.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, count]) => `${prefix}${name}/ (${count} files)`),
    ...direct
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((file) => `${file.path} (${file.size} bytes)`),
  ];
  return {
    path: base || ".",
    total: entries.length,
    entries: entries.slice(offset, offset + limit),
    nextOffset: offset + limit < entries.length ? offset + limit : null,
  };
}
