import { CommandError } from "../../shared/command-error";

const EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
const DDG_LITE_ENDPOINT = "https://lite.duckduckgo.com/lite/";
const MAX_WEB_SEARCH_RESPONSE_BYTES = 64 * 1024;
const MAX_WEB_SEARCH_TEXT_CHARS = 20_000;
const WEB_TOOL_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_LOOKUPS_GLOBAL = 6;
const MAX_CONCURRENT_LOOKUPS_PER_USER = 2;

const ALLOWED_OCI_REGISTRIES: Readonly<Record<string, { apiHost: string; canonical: string }>> = {
  "docker.io": { apiHost: "registry-1.docker.io", canonical: "docker.io" },
  "index.docker.io": { apiHost: "registry-1.docker.io", canonical: "docker.io" },
  "registry-1.docker.io": { apiHost: "registry-1.docker.io", canonical: "docker.io" },
  "ghcr.io": { apiHost: "ghcr.io", canonical: "ghcr.io" },
  "gcr.io": { apiHost: "gcr.io", canonical: "gcr.io" },
  "quay.io": { apiHost: "quay.io", canonical: "quay.io" },
  "mcr.microsoft.com": { apiHost: "mcr.microsoft.com", canonical: "mcr.microsoft.com" },
};

const ALLOWED_OCI_TOKEN_HOSTS = new Set([
  "auth.docker.io",
  "ghcr.io",
  "gcr.io",
  "quay.io",
  "mcr.microsoft.com",
  "login.microsoftonline.com",
]);

const REPO_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export function webSearchEnabled(): boolean {
  return process.env["KABIRO_WEB_SEARCH"]?.trim().toLowerCase() !== "false";
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = maxBytes - total;
    if (remaining <= 0) {
      await reader.cancel().catch(() => {});
      break;
    }
    const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
    chunks.push(slice);
    total += slice.byteLength;
    if (total >= maxBytes) {
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function searchDuckDuckGoLite(
  query: string,
  numResults: number,
  signal: AbortSignal,
  doFetch: typeof fetch,
): Promise<string | null> {
  const response = await doFetch(DDG_LITE_ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "Kabiro/1.0 (+https://kabiro.dev)",
    },
    body: new URLSearchParams({ q: query }).toString(),
    signal,
  });
  if (!response.ok) return null;
  const html = await readBoundedText(response, MAX_WEB_SEARCH_RESPONSE_BYTES);
  const items: string[] = [];
  const linkRe =
    /<a[^>]*class=['"]result-link['"][^>]*href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;
  const links = [...html.matchAll(linkRe)];
  const snippets = [...html.matchAll(snippetRe)];
  for (let i = 0; i < Math.min(numResults, links.length); i++) {
    const href = decodeHtmlEntities(links[i]?.[1] ?? "");
    const title = decodeHtmlEntities((links[i]?.[2] ?? "").replace(/<[^>]+>/g, ""));
    const snippet = decodeHtmlEntities((snippets[i]?.[1] ?? "").replace(/<[^>]+>/g, ""));
    if (!title) continue;
    items.push(`- ${title}${href ? ` (${href})` : ""}${snippet ? `\n  ${snippet}` : ""}`);
  }
  return items.length ? items.join("\n\n") : null;
}

export function parsePublicImageReference(raw: string): {
  canonical: string;
  apiHost: string;
  repository: string;
  tag: string;
} {
  const trimmed = raw.trim().replace(/^https?:\/\//i, "");
  if (!trimmed || trimmed.includes("@")) {
    throw new CommandError(
      "invalid",
      "Provide an untagged or tagged public image reference without @sha256 (e.g. redis:7-alpine or ghcr.io/org/app:1.0).",
    );
  }
  const slashIdx = trimmed.indexOf("/");
  const firstSegment = slashIdx >= 0 ? trimmed.slice(0, slashIdx) : "";
  const hasExplicitRegistry =
    slashIdx >= 0 && (firstSegment.includes(".") || firstSegment.includes(":"));
  const rawRegistry = hasExplicitRegistry ? firstSegment.toLowerCase() : "docker.io";
  const registry = ALLOWED_OCI_REGISTRIES[rawRegistry];
  if (!registry) {
    throw new CommandError(
      "invalid",
      `Unsupported registry "${rawRegistry}". Allowed public registries: docker.io, ghcr.io, gcr.io, quay.io, mcr.microsoft.com.`,
    );
  }
  const remainder = hasExplicitRegistry ? trimmed.slice(slashIdx + 1) : trimmed;
  const colonIdx = remainder.lastIndexOf(":");
  const rawRepo = colonIdx >= 0 ? remainder.slice(0, colonIdx) : remainder;
  const tag = colonIdx >= 0 ? remainder.slice(colonIdx + 1) : "latest";
  const repository =
    registry.canonical === "docker.io" && !rawRepo.includes("/")
      ? `library/${rawRepo.toLowerCase()}`
      : rawRepo.toLowerCase();
  if (!REPO_RE.test(repository) || !TAG_RE.test(tag)) {
    throw new CommandError("invalid", "Invalid container image repository or tag.");
  }
  return { canonical: registry.canonical, apiHost: registry.apiHost, repository, tag };
}

function parseBearerChallenge(header: string | null): {
  realm: string;
  service?: string | undefined;
  scope?: string | undefined;
} | null {
  if (!header || !/^Bearer\s+/i.test(header)) return null;
  const params: Record<string, string> = {};
  for (const match of header.matchAll(/([a-zA-Z0-9_-]+)="([^"]+)"/g)) {
    if (match[1] && match[2]) params[match[1].toLowerCase()] = match[2];
  }
  return params["realm"]
    ? { realm: params["realm"], service: params["service"], scope: params["scope"] }
    : null;
}

async function runExaOrFallback(
  cleanQuery: string,
  numResults: number,
  signal: AbortSignal,
  doFetch: typeof fetch,
  allowFallback: boolean,
): Promise<
  { ok: true; query: string; results: string } | { ok: false; query: string; error: string }
> {
  const exaApiKey = process.env["KABIRO_EXA_API_KEY"]?.trim();
  const response = await doFetch(EXA_MCP_ENDPOINT, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(exaApiKey ? { "x-api-key": exaApiKey } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: {
          query: cleanQuery,
          type: "auto",
          numResults,
          livecrawl: "fallback",
        },
      },
    }),
    signal,
  });
  const raw = await readBoundedText(response, MAX_WEB_SEARCH_RESPONSE_BYTES);
  let exaError = `Web search returned HTTP ${response.status}.`;
  if (response.ok) {
    const jsonLine =
      raw
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? raw;
    const parsed = JSON.parse(jsonLine) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean };
      error?: { message?: string };
    };
    if (!parsed.error?.message && !parsed.result?.isError) {
      const text = (parsed.result?.content ?? [])
        .map((c) => c.text ?? "")
        .filter(Boolean)
        .join("\n\n")
        .trim();
      return {
        ok: true,
        query: cleanQuery,
        results: text
          ? text.slice(0, MAX_WEB_SEARCH_TEXT_CHARS)
          : "No web search results found for this query.",
      };
    }
    exaError = parsed.error?.message ?? parsed.result?.content?.[0]?.text ?? "Web search failed.";
  }
  if (allowFallback) {
    const fallback = await searchDuckDuckGoLite(cleanQuery, numResults, signal, doFetch).catch(
      () => null,
    );
    if (fallback) {
      return { ok: true, query: cleanQuery, results: fallback.slice(0, MAX_WEB_SEARCH_TEXT_CHARS) };
    }
  }
  return { ok: false, query: cleanQuery, error: exaError };
}

export async function searchWeb(
  query: string,
  options?: {
    numResults?: number | undefined;
    signal?: AbortSignal | undefined;
    fetchImpl?: typeof fetch | undefined;
  },
): Promise<
  { ok: true; query: string; results: string } | { ok: false; query: string; error: string }
> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return { ok: false, query: "", error: "Search query is empty." };
  if (!webSearchEnabled()) {
    return {
      ok: false,
      query: cleanQuery,
      error: "Built-in web search is disabled on this installation (KABIRO_WEB_SEARCH=false).",
    };
  }
  const numResults = Math.min(8, Math.max(1, Math.trunc(options?.numResults ?? 6)));
  const signal = options?.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(WEB_TOOL_TIMEOUT_MS)])
    : AbortSignal.timeout(WEB_TOOL_TIMEOUT_MS);
  try {
    return await runExaOrFallback(
      cleanQuery,
      numResults,
      signal,
      options?.fetchImpl ?? fetch,
      !options?.fetchImpl,
    );
  } catch (cause) {
    return {
      ok: false,
      query: cleanQuery,
      error: cause instanceof Error ? cause.message : "Web search request failed.",
    };
  }
}

export async function resolveImageDigest(
  imageRef: string,
  options?: { signal?: AbortSignal | undefined; fetchImpl?: typeof fetch | undefined },
): Promise<{
  image: string;
  digest: string;
  registry: string;
  repository: string;
  tag: string;
}> {
  const ref = parsePublicImageReference(imageRef);
  const signal = options?.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(WEB_TOOL_TIMEOUT_MS)])
    : AbortSignal.timeout(WEB_TOOL_TIMEOUT_MS);
  const doFetch = options?.fetchImpl ?? fetch;
  const manifestURL = `https://${ref.apiHost}/v2/${ref.repository}/manifests/${encodeURIComponent(ref.tag)}`;

  let res = await doFetch(manifestURL, {
    method: "HEAD",
    headers: { Accept: MANIFEST_ACCEPT },
    redirect: "error",
    signal,
  });
  if (res.status === 401) {
    const challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    if (!challenge) {
      throw new CommandError("unavailable", "Registry required unsupported authentication.");
    }
    const tokenURL = new URL(challenge.realm);
    if (tokenURL.protocol !== "https:" || !ALLOWED_OCI_TOKEN_HOSTS.has(tokenURL.hostname)) {
      throw new CommandError("forbidden", "Registry token endpoint is not on the allowlist.");
    }
    if (challenge.service) tokenURL.searchParams.set("service", challenge.service);
    if (challenge.scope) tokenURL.searchParams.set("scope", challenge.scope);
    const tokenRes = await doFetch(tokenURL.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (!tokenRes.ok) {
      throw new CommandError(
        "unavailable",
        `Registry token exchange failed (HTTP ${tokenRes.status}).`,
      );
    }
    const tokenJson = JSON.parse(await readBoundedText(tokenRes, 32 * 1024)) as {
      token?: string;
      access_token?: string;
    };
    const token = tokenJson.token ?? tokenJson.access_token;
    if (!token) throw new CommandError("unavailable", "Registry did not return a pull token.");
    res = await doFetch(manifestURL, {
      method: "HEAD",
      headers: { Accept: MANIFEST_ACCEPT, Authorization: `Bearer ${token}` },
      redirect: "error",
      signal,
    });
  }
  if (!res.ok) {
    throw new CommandError(
      res.status === 404 ? "not-found" : "unavailable",
      `Could not resolve image manifest for ${ref.canonical}/${ref.repository}:${ref.tag} (HTTP ${res.status}).`,
    );
  }
  const digest = (res.headers.get("docker-content-digest") ?? "").trim().toLowerCase();
  if (!DIGEST_RE.test(digest)) {
    throw new CommandError(
      "unavailable",
      "Registry response did not include a valid sha256 digest.",
    );
  }
  return {
    image: `${ref.canonical}/${ref.repository}:${ref.tag}@${digest}`,
    digest,
    registry: ref.canonical,
    repository: ref.repository,
    tag: ref.tag,
  };
}

export function createWebLookupLimiter() {
  let activeGlobal = 0;
  const activeByUser = new Map<string, number>();

  async function run<T>(userID: string | undefined, fn: () => Promise<T>): Promise<T> {
    const userCount = userID ? (activeByUser.get(userID) ?? 0) : 0;
    if (
      activeGlobal >= MAX_CONCURRENT_LOOKUPS_GLOBAL ||
      (userID && userCount >= MAX_CONCURRENT_LOOKUPS_PER_USER)
    ) {
      throw new CommandError(
        "unavailable",
        "Too many concurrent web or registry lookups in progress. Try again shortly.",
      );
    }
    activeGlobal += 1;
    if (userID) activeByUser.set(userID, userCount + 1);
    try {
      return await fn();
    } finally {
      activeGlobal = Math.max(0, activeGlobal - 1);
      if (userID) {
        const next = (activeByUser.get(userID) ?? 1) - 1;
        if (next <= 0) activeByUser.delete(userID);
        else activeByUser.set(userID, next);
      }
    }
  }

  return {
    searchWeb: (
      query: string,
      options?: {
        userID?: string | undefined;
        numResults?: number | undefined;
        signal?: AbortSignal | undefined;
        fetchImpl?: typeof fetch | undefined;
      },
    ) => run(options?.userID, () => searchWeb(query, options)),
    resolveImageDigest: (
      imageRef: string,
      options?: {
        userID?: string | undefined;
        signal?: AbortSignal | undefined;
        fetchImpl?: typeof fetch | undefined;
      },
    ) => run(options?.userID, () => resolveImageDigest(imageRef, options)),
  };
}
