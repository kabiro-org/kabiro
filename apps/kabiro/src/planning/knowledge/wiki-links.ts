import { Marked } from "marked";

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
