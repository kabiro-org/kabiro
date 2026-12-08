import { isolatedRuntimeOrigin } from "../../shared/runtime-origins";

// TLS ends at the operator's Ingress. Restore only the configured public
// identities from its preserved Host, never a caller's forwarded headers.
// Internal Services and unrelated listeners retain their actual transport URL.
export function kabiroRequestURL(request: Request, kabiroOrigin?: string) {
  const received = new URL(request.url);
  if (!kabiroOrigin) return received;
  const configured = new URL(kabiroOrigin);
  if (
    !["http:", "https:"].includes(configured.protocol) ||
    configured.username ||
    configured.password ||
    configured.pathname !== "/" ||
    configured.search ||
    configured.hash
  )
    throw new Error("Kabiro public URL must be an HTTP(S) origin");
  if (received.protocol !== "http:" || configured.protocol !== "https:") return received;
  const publicURL = new URL(received);
  publicURL.protocol = configured.protocol;
  if (publicURL.host === configured.host) return publicURL;
  const runtimeSuffix = new URL(isolatedRuntimeOrigin(configured.origin, "request")).hostname.slice(
    "request".length,
  );
  const label = publicURL.hostname.slice(0, -runtimeSuffix.length);
  if (
    publicURL.port === configured.port &&
    publicURL.hostname.endsWith(runtimeSuffix) &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
  )
    return publicURL;
  return received;
}
