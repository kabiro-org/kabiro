import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { formatUuidV5 } from "./schema-primitives";

const DEV_PACKAGE_REGISTRY_EGRESS_HOSTS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "proxy.golang.org",
  "sum.golang.org",
  "index.crates.io",
  "static.crates.io",
  "crates.io",
  "objects.githubusercontent.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "nodejs.org",
  "bun.sh",
  "rubygems.org",
  "repo1.maven.org",
  "api.nuget.org",
] as const;

export function resolveActorEgressRules(options: {
  connectorHost: string;
  connectorPort: number;
  egressHosts?: readonly string[] | undefined;
  openRegistryEgress?: boolean | undefined;
  isolated?: boolean | undefined;
}): Array<{ tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } }> {
  const extraHosts = (options.egressHosts ?? []).filter((h) => h !== options.connectorHost);
  const httpsHosts = [
    ...new Set([
      ...extraHosts,
      ...(options.openRegistryEgress === true && !options.isolated
        ? DEV_PACKAGE_REGISTRY_EGRESS_HOSTS
        : []),
    ]),
  ];
  if (options.connectorPort === 443)
    return [
      {
        tlsPassthrough: {
          hostnames: [...new Set([options.connectorHost, ...httpsHosts])],
          ports: { numbers: [443] },
        },
      },
    ];
  return [
    {
      tlsPassthrough: {
        hostnames: [options.connectorHost],
        ports: { numbers: [options.connectorPort] },
      },
    },
    ...(httpsHosts.length
      ? [{ tlsPassthrough: { hostnames: httpsHosts, ports: { numbers: [443] } } }]
      : []),
  ];
}

const isPlainUrl = (url: URL, protocol: string | readonly string[], expectedPath?: string) =>
  (typeof protocol === "string" ? url.protocol === protocol : protocol.includes(url.protocol)) &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  (expectedPath === undefined || url.pathname === expectedPath);

export function substrateKabiroURL(path: string, binding: unknown) {
  const { connectorURL } = z.object({ connectorURL: z.url() }).parse(binding);
  const url = new URL(connectorURL);
  if (!isPlainUrl(url, "wss:", "/internal/runtime-connect"))
    throw new Error("Native callback requires the exact admitted WSS Connector binding");
  url.protocol = "https:";
  const callback = new URL(path, url.origin);
  if (
    !path.startsWith("/internal/") ||
    callback.origin !== url.origin ||
    !callback.pathname.startsWith("/internal/") ||
    callback.search ||
    callback.hash
  )
    throw new Error("Native callback must stay within its bound Kabiro origin");
  return callback.href;
}

const isLoopbackLocalhost = (h: string) => h === "localhost" || h.endsWith(".localhost");

export function substrateRepositoryCloneURL(
  repositoryURL: string,
  binding: unknown,
  environment: Record<string, string | undefined> = process.env,
) {
  const native = z
    .object({ connectorURL: z.url(), egressHosts: z.array(z.string()).default([]) })
    .parse(binding);
  const publicURL = environment["KABIRO_FORGEJO_PUBLIC_URL"];
  const cloneOrigin = environment["KABIRO_FORGEJO_ACTOR_URL"] || publicURL;
  const apiURL = environment["KABIRO_FORGEJO_API_URL"];
  if (!cloneOrigin || !apiURL)
    throw new Error("Native Git requires the configured Forge HTTPS origin");
  const connector = new URL(native.connectorURL);
  const forge = new URL(cloneOrigin);
  const repository = new URL(repositoryURL);
  if (
    !isPlainUrl(connector, "wss:", "/internal/runtime-connect") ||
    !isPlainUrl(forge, "https:", "/") ||
    isLoopbackLocalhost(connector.hostname) ||
    isLoopbackLocalhost(forge.hostname) ||
    Number(forge.port || 443) !== Number(connector.port || 443) ||
    ![connector.hostname, ...native.egressHosts].includes(forge.hostname)
  )
    throw new Error("Native Git requires an admitted Forge TLS origin on the pinned port");
  const admittedRepoOrigins = [
    new URL(apiURL).origin,
    forge.origin,
    ...(publicURL ? [new URL(publicURL).origin] : []),
  ];
  const parts = repository.pathname.split("/").slice(1).map(decodeURIComponent);
  if (
    !isPlainUrl(repository, ["http:", "https:"]) ||
    !admittedRepoOrigins.includes(repository.origin) ||
    parts.length !== 2 ||
    parts.some((p) => !p || p === "." || p === ".." || /[/\\\0]/.test(p))
  )
    throw new Error("Native Git repository is outside the configured Forge");
  const destination = new URL(forge.origin);
  destination.pathname = repository.pathname;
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

const assertPositiveGen = (g: number) => {
  if (!Number.isSafeInteger(g) || g < 1) throw new Error("Generation must be positive");
};

function hmacToken(secret: string, payload: string, generation?: number) {
  if (!secret) throw new Error("Runtime connector secret is required");
  if (generation !== undefined) assertPositiveGen(generation);
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function runtimeIdentity(projectID: string, generation: number) {
  assertPositiveGen(generation);
  return {
    attemptID: formatUuidV5(createHash("sha256").update(`${projectID}:${generation}`).digest()),
  };
}

export const hashConnectorToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");
export const runtimePublicationToken = (secret: string, publicationID: string) =>
  hmacToken(secret, `kabiro-publication:${publicationID}`);

export function runtimeConnectorTokens(secret: string, attemptID: string, generation: number) {
  return {
    parent: hmacToken(
      secret,
      `kabiro-runtime-connector-v1:${attemptID}:${generation}:parent`,
      generation,
    ),
    child: hmacToken(
      secret,
      `kabiro-runtime-connector-v1:${attemptID}:${generation}:child`,
      generation,
    ),
  };
}

export function runtimeProjectParentBootstrapToken(secret: string, projectID: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectID))
    throw new Error("Invalid native Project identity");
  return hmacToken(secret, `kabiro-project-parent-v2:${projectID}`);
}

export function runtimeProjectEntryTokenV2(secret: string, projectID: string, container: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectID))
    throw new Error("Invalid native Project identity");
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(container))
    throw new Error("Invalid native Project container name");
  return hmacToken(secret, `kabiro-project-entry-v2:${projectID}:${container}`);
}

export const runtimeModelToken = (secret: string, attemptID: string, generation: number) =>
  hmacToken(secret, `kabiro-model-relay-v1:${attemptID}:${generation}`, generation);
export const runtimeBuildBrowserToken = (secret: string, attemptID: string, generation: number) =>
  hmacToken(secret, `kabiro-build-browser-runtime-v1:${attemptID}:${generation}`, generation);
export const runtimeLearningMcpToken = (secret: string, attemptID: string, generation: number) =>
  hmacToken(secret, `kabiro-learning-mcp-v1:${attemptID}:${generation}`, generation);

export const nativeLifecycleWindowMS = 420_000;
