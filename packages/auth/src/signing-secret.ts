const developmentSigningSecret = "local-development-secret-change-before-production";
const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isDevelopmentOrigin(
  baseURL: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  try {
    return env["NODE_ENV"] !== "production" && loopbackHosts.has(new URL(baseURL).hostname);
  } catch {
    return false;
  }
}

export function kabiroSigningSecret(env: Record<string, string | undefined> = process.env) {
  const configured = env["KABIRO_AUTH_SECRET"];
  const development =
    isDevelopmentOrigin(env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000", env) &&
    loopbackHosts.has(env["KABIRO_HOST"] ?? "127.0.0.1");
  if (configured && configured !== developmentSigningSecret) {
    if (!development && configured.length < 32)
      throw new Error("KABIRO_AUTH_SECRET must be at least 32 characters outside development");
    return configured;
  }
  if (development) return developmentSigningSecret;
  throw new Error(
    "Configure a unique KABIRO_AUTH_SECRET; the development secret is only valid on a loopback listener",
  );
}
