import { createHash, createHmac } from "node:crypto";
import { deterministicUuid } from "./digests";

export const runtimeKabiroMcpToken = (secret: string, workspaceID: string) =>
  createHmac("sha256", secret).update(`kabiro-mcp:${workspaceID}`).digest("hex");

const DEV_PACKAGE_REGISTRY_EGRESS_HOSTS =
  "registry.npmjs.org registry.yarnpkg.com pypi.org files.pythonhosted.org proxy.golang.org sum.golang.org index.crates.io static.crates.io crates.io objects.githubusercontent.com codeload.github.com raw.githubusercontent.com release-assets.githubusercontent.com nodejs.org bun.sh rubygems.org repo1.maven.org api.nuget.org".split(
    " ",
  );

export function resolveActorEgressRules(options: {
  connectorHost: string;
  connectorPort: number;
  egressHosts?: readonly string[] | undefined;
  openRegistryEgress?: boolean | undefined;
  isolated?: boolean | undefined;
}): Array<{ tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } }> {
  const httpsHosts = [
    ...new Set([
      ...(options.egressHosts ?? []).filter((h) => h !== options.connectorHost),
      ...(options.openRegistryEgress === true && !options.isolated
        ? DEV_PACKAGE_REGISTRY_EGRESS_HOSTS
        : []),
    ]),
  ];
  const rule = (hostnames: string[], port: number) => ({
    tlsPassthrough: { hostnames, ports: { numbers: [port] } },
  });
  return options.connectorPort === 443
    ? [rule([...new Set([options.connectorHost, ...httpsHosts])], 443)]
    : [
        rule([options.connectorHost], options.connectorPort),
        ...(httpsHosts.length ? [rule(httpsHosts, 443)] : []),
      ];
}

// Thin origin helpers kept compatible for agents/** callers (no Byzantine URI-suffix/mTLS distrust).
export function substrateKabiroURL(path: string, binding: unknown): string {
  const connectorURL = (binding as { connectorURL?: unknown } | null)?.connectorURL;
  if (typeof connectorURL !== "string") throw new Error("Kabiro connector URL is required");
  return new URL(path, new URL(connectorURL).origin).href;
}

export function substrateRepositoryCloneURL(
  repositoryURL: string,
  _binding?: unknown,
  environment: Record<string, string | undefined> = process.env,
): string {
  const origin =
    environment["KABIRO_FORGEJO_ACTOR_URL"] || environment["KABIRO_FORGEJO_PUBLIC_URL"];
  if (!origin) return repositoryURL;
  const destination = new URL(origin);
  destination.pathname = new URL(repositoryURL).pathname;
  return destination.href;
}

export class RuntimeParentOperationError extends Error {
  constructor(
    readonly action: string,
    message: string,
  ) {
    super(message);
    this.name = "RuntimeParentOperationError";
  }
}

function hmacToken(secret: string, payload: string) {
  if (!secret) throw new Error("Runtime connector secret is required");
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export const runtimeIdentity = (projectID: string, generation = 1) => ({
  attemptID: deterministicUuid(`${projectID}:${generation}`),
});

export const hashConnectorToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export const runtimePublicationToken = (secret: string, publicationID: string) =>
  hmacToken(secret, `kabiro-publication:${publicationID}`);
export const runtimeConnectorToken = (secret: string, attemptID: string, generation = 1) =>
  hmacToken(secret, `kabiro-runtime-connector-v1:${attemptID}:${generation}`);
export const runtimeModelToken = (secret: string, attemptID: string, generation = 1) =>
  hmacToken(secret, `kabiro-model-relay-v1:${attemptID}:${generation}`);
export const runtimeBuildBrowserToken = (secret: string, attemptID: string, generation = 1) =>
  hmacToken(secret, `kabiro-build-browser-runtime-v1:${attemptID}:${generation}`);

export function runtimeProjectEntryToken(secret: string, projectID: string, container: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectID))
    throw new Error("Invalid native Project identity");
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(container))
    throw new Error("Invalid native Project container name");
  return hmacToken(secret, `kabiro-project-entry-v2:${projectID}:${container}`);
}

export const nativeLifecycleWindowMS = 420_000;
