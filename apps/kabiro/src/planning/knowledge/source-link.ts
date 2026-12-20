export type RepositoryOrigins = { browser: string; transport: string };

const validHttp = (u: URL) =>
  ["http:", "https:"].includes(u.protocol) && !u.username && !u.password;

export function repositoryBrowserURL(
  repositoryURL: string,
  origins?: RepositoryOrigins,
): string | undefined {
  try {
    const url = new URL(repositoryURL);
    if (!validHttp(url)) return;
    if (origins) {
      const [browser, transport] = [new URL(origins.browser), new URL(origins.transport)];
      for (const o of [browser, transport])
        if (!validHttp(o) || o.pathname !== "/" || o.search || o.hash) return;
      if (url.origin === transport.origin) {
        url.protocol = browser.protocol;
        url.host = browser.host;
        url.port = browser.port;
      }
    }
    return url.href;
  } catch {
    return;
  }
}

export function repositoryLink(repositoryURL: string, commit: string, path?: string) {
  try {
    const url = new URL(repositoryURL);
    if (!validHttp(url) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit)) return;
    if (
      path !== undefined &&
      (path.split("/").some((p) => !p || p === "." || p === "..") || path.includes("\\"))
    )
      return;
    const repo = url.pathname.replace(/\.git\/?$/, "").replace(/\/$/, "");
    url.pathname =
      path === undefined
        ? `${repo}/commit/${commit}`
        : `${repo}/src/commit/${commit}/${path.split("/").map(encodeURIComponent).join("/")}`;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return;
  }
}
