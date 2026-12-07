// Keep Bun's ordinary 128 MiB HTTP ingress ceiling explicit. Individual
// protocols can be narrower; a multimodal model history is not a text paste.
export const maximumHTTPRequestBytes = 128 * 1024 * 1024;

export function json(value: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(value, headers ? { status, headers } : { status });
}

export function sameKabiroOrigin(request: Request, kabiroOrigin?: string) {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const actual = new URL(origin);
    const expected = new URL(
      kabiroOrigin ?? process.env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000",
    );
    if (actual.origin === expected.origin) return true;
    const loopback = (host: string) => host === "localhost" || host === "127.0.0.1";
    return (
      process.env["NODE_ENV"] !== "production" &&
      actual.protocol === expected.protocol &&
      actual.port === expected.port &&
      loopback(actual.hostname) &&
      loopback(expected.hostname)
    );
  } catch {
    return false;
  }
}
