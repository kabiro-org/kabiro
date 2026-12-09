import { Marked } from "marked";

const footer = /^(?:#{1,6}\s+)?sources\s*:?\s*$/im;
const fence = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/;

/** Removes a closing "Sources" section. Kabiro supplies provenance, so a repair round is wasted on it. */
export function stripSourcesFooter(body: string) {
  const match = footer.exec(body);
  if (!match) return body;
  const rest = body.slice(match.index + match[0].length);
  // A later heading means the section is not a footer; leave it to the writer to repair.
  if (/^#{1,6}\s+\S/m.test(rest)) return body;
  return body.slice(0, match.index).trimEnd();
}

/**
 * Turns a link to a guide that is not published (planned for later, or a slug the writer got
 * wrong) into plain text. The words survive; a writer round to say so costs two sequential
 * model calls.
 */
export function unlinkUnavailableGuides(body: string, published: ReadonlySet<string>) {
  return body
    .split(fence)
    .map((part, index) =>
      index % 2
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

/** Facts a reader can check: numbers, code spans, paths, identifiers, URLs and wiki links. */
export function factTokens(body: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of body.matchAll(code)) {
    const value = match[1];
    if (value) tokens.add(value.trim().toLowerCase());
  }
  for (const match of body.matchAll(/\d+(?:[.,:]\d+)*/g)) tokens.add(match[0]);
  for (const match of body.matchAll(/https?:\/\/[^\s)>\]]+|#wiki\/[a-z0-9-]+/g))
    tokens.add(match[0].toLowerCase());
  for (const match of body.matchAll(identifier)) tokens.add(match[0].toLowerCase());
  return tokens;
}

/**
 * True when the draft only rewords the checked page: it adds no fact token, grows by at most a
 * fifth and none of its cited files changed. The independent page check is for new facts.
 */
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

const SKIPPED_TOKEN_TYPES = new Set(["code", "codespan", "html", "image"]);
const CHILD_TOKEN_KEYS = ["tokens", "items", "header", "rows"] as const;

function inspectLinkToken(
  token: Record<string, unknown>,
  titles: ReadonlyMap<string, string>,
  issues: Set<string>,
) {
  const href = token["href"];
  const slug = typeof href === "string" && /^#wiki\/([a-z0-9-]+)$/.exec(href)?.[1];
  if (slug && !titles.has(slug)) issues.add(`Unavailable internal link ${slug}`);
}

function inspectBareWikiText(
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

function inspectMarkdownToken(
  value: unknown,
  titles: ReadonlyMap<string, string>,
  issues: Set<string>,
) {
  if (Array.isArray(value)) {
    for (const child of value) inspectMarkdownToken(child, titles, issues);
    return;
  }
  if (!value || typeof value !== "object") return;
  const token = value as Record<string, unknown>;
  if (token["type"] === "link") {
    inspectLinkToken(token, titles, issues);
    return;
  }
  if (SKIPPED_TOKEN_TYPES.has(String(token["type"]))) return;
  if (token["type"] === "text" && !token["tokens"] && typeof token["text"] === "string") {
    inspectBareWikiText(token["text"], titles, issues);
  }
  for (const key of CHILD_TOKEN_KEYS) inspectMarkdownToken(token[key], titles, issues);
}

// Inspect Markdown tokens, not code examples or text inside an authored link.
export function wikiLinkIssues(
  body: string,
  pages: readonly { slug: string; title: string; state: string }[],
): string[] {
  const titles = new Map(
    pages.filter((page) => page.state === "active").map((page) => [page.slug, page.title]),
  );
  const issues = new Set<string>();
  inspectMarkdownToken(new Marked().lexer(body), titles, issues);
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

/**
 * A bounded view of one file. The whole text stays in the Topic's read set for citation checks;
 * agents receive at most maxChars and a 1-based nextStartLine to continue with readSource.
 */
export function sourceExcerpt(file: SourceFile, maxChars: number, startLine = 1): SourceExcerpt {
  if (startLine <= 1 && file.content.length <= maxChars) return file;
  if (maxChars <= 0)
    return {
      path: file.path,
      content: "",
      truncated: true,
      nextStartLine: Math.max(startLine, 1),
      totalLines: file.content.split("\n").length,
    };
  const lines = file.content.split("\n");
  const selected: string[] = [];
  let length = 0;
  let index = Math.min(Math.max(startLine, 1) - 1, lines.length);
  for (; index < lines.length; index++) {
    const size = (lines[index]?.length ?? 0) + (selected.length ? 1 : 0);
    if (length + size > maxChars) break;
    selected.push(lines[index] ?? "");
    length += size;
  }
  // One line longer than the whole budget is cut rather than hidden.
  if (!selected.length && index < lines.length) {
    selected.push((lines[index] ?? "").slice(0, Math.max(maxChars, 0)));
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

/** Excerpts for a prompt. Files past the shared budget keep only their path and a truncated flag. */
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

/** README sections and documentation paths to investigate, not required Wiki pages. */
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
type Directory = { files: number; bytes: number; children: Map<string, Directory> };

const manifestPattern =
  /(^|\/)(package\.json|go\.mod|pyproject\.toml|cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|composer\.json|gemfile|dockerfile|docker-compose\.ya?ml|astro\.config\.[mc]?[jt]s|vite\.config\.[mc]?[jt]s|next\.config\.[mc]?[jt]s|actor-template\.json|system\.json)$/i;
const documentPattern = /(?:\.mdx?|(?:^|\/)readme)$/i;

function buildDirectoryTree(files: readonly InventoryFile[]) {
  const root: Directory = { files: 0, bytes: 0, children: new Map() };
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    node.files += 1;
    node.bytes += file.size;
    for (const part of parts.slice(0, -1)) {
      let child = node.children.get(part);
      if (!child) {
        child = { files: 0, bytes: 0, children: new Map() };
        node.children.set(part, child);
      }
      child.files += 1;
      child.bytes += file.size;
      node = child;
    }
  }
  return root;
}

function walkDirectoryTree(
  node: Directory,
  depth: number,
  prefix: string,
  lines: string[],
  budget: number,
) {
  const children = [...node.children.entries()].sort(
    (a, b) => b[1].files - a[1].files || a[0].localeCompare(b[0]),
  );
  for (const [name, child] of children) {
    if (lines.length >= budget) return;
    lines.push(`${prefix}${name}/ (${child.files} files)`);
    if (depth > 1) walkDirectoryTree(child, depth - 1, `${prefix}  `, lines, budget);
  }
}

/**
 * A compact, deterministic orientation for Wiki agents. It replaces the complete file list:
 * agents discover paths with the directory and search tools and read only what they need.
 */
export function repositoryMap(
  files: readonly InventoryFile[],
  actorTemplatePath = ".kabiro/actor-template.json",
) {
  const root = buildDirectoryTree(files);
  const tree: string[] = [];
  walkDirectoryTree(root, 3, "", tree, 120);
  const nativePaths = [actorTemplatePath, ".kabiro/system.json"];
  const manifestRank = (path: string) => {
    const rank = nativePaths.indexOf(path);
    return rank < 0 ? nativePaths.length : rank;
  };
  const manifests = files
    .filter((file) => nativePaths.includes(file.path) || manifestPattern.test(file.path))
    .sort(
      (a, b) =>
        manifestRank(a.path) - manifestRank(b.path) ||
        a.path.split("/").length - b.path.split("/").length ||
        a.path.localeCompare(b.path),
    )
    .slice(0, 40)
    .map((file) => file.path);
  const documents = files
    .filter((file) => documentPattern.test(file.path))
    .sort(
      (a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path),
    )
    .slice(0, 30)
    .map((file) => file.path);
  return {
    files: root.files,
    note: "This is a map, not the file list. Use listDirectory and findFiles to discover paths, then readSource for the few files you need.",
    directories: tree,
    manifests,
    documents,
  };
}

function normalizeDirectoryPath(path: string) {
  return path.replace(/^\/+|\/+$/g, "");
}

/** One level of a directory: child directories with counts, then files, paged. */
export function listDirectory(
  files: readonly InventoryFile[],
  path: string,
  offset = 0,
  limit = 60,
) {
  const base = normalizeDirectoryPath(path);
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
