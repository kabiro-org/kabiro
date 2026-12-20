import type { IncomingHttpHeaders } from "node:http";

const PREFIX_RE =
  /^\/runtime\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/(app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function appProxyContext(headers: IncomingHttpHeaders | Headers) {
  const get = (k: string) => (headers instanceof Headers ? headers.get(k) : headers[k]);
  const host = get("x-forwarded-host");
  const proto = get("x-forwarded-proto");
  const prefix = get("x-forwarded-prefix");
  if (
    typeof host !== "string" ||
    (proto !== "http" && proto !== "https") ||
    typeof prefix !== "string"
  )
    return;
  const id =
    prefix.match(PREFIX_RE)?.[1]?.replaceAll("-", "") ??
    (prefix === "" ? host.match(/^([a-f0-9]{32})-app\.runtime\./)?.[1] : undefined);
  if (!id) return;
  try {
    const u = new URL(`${proto}://${host}`);
    const label = `${id}-app.runtime.`;
    if (u.host !== host || u.pathname !== "/" || u.search || u.hash) return;
    if (!u.hostname.startsWith(label) || u.hostname.length > 253) return;
    const domain = u.hostname.slice(label.length);
    if (!domain.split(".").every((v) => LABEL_RE.test(v))) return;
    if (domain !== "localhost" && proto !== "https") return;
    return { origin: u.origin, basePath: prefix };
  } catch {
    return;
  }
}
