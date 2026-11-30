export function sourceReviewURL(pullRequestURL: string | undefined) {
  if (!pullRequestURL) return undefined;
  try {
    const url = new URL(pullRequestURL);
    const path = url.pathname.replace(/\/$/, "");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      !/\/pulls\/[1-9]\d*$/.test(path)
    )
      return undefined;
    url.pathname = `${path}/files`;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * Wraps a Forgejo web URL in the Factory OIDC sign-in trampoline so clicking a
 * Git/PR/CI link from Factory authenticates seamlessly without ever hitting a
 * private-repo 404.
 */
export function forgejoSsoURL(rawURL: string | undefined): string | undefined {
  if (!rawURL) return undefined;
  try {
    const url = new URL(rawURL);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      return undefined;
    }
    if (url.pathname.startsWith("/user/oauth2/")) return url.href;
    const targetPath = `${url.pathname}${url.search}${url.hash}` || "/";
    return `${url.origin}/user/oauth2/Factory?redirect_to=${encodeURIComponent(targetPath)}`;
  } catch {
    return undefined;
  }
}
