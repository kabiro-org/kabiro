import { createHash, createHmac } from "node:crypto";
import { z } from "zod";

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
  const extraHosts = (options.egressHosts ?? []).filter((host) => host !== options.connectorHost);
  const httpsHosts =
    options.openRegistryEgress === true && !options.isolated
      ? [...new Set([...extraHosts, ...DEV_PACKAGE_REGISTRY_EGRESS_HOSTS])]
      : [...new Set(extraHosts)];
  if (options.connectorPort === 443) {
    return [
      {
        tlsPassthrough: {
          hostnames: [...new Set([options.connectorHost, ...httpsHosts])],
          ports: { numbers: [443] },
        },
      },
    ];
  }
  const rules: Array<{ tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } }> = [
    {
      tlsPassthrough: {
        hostnames: [options.connectorHost],
        ports: { numbers: [options.connectorPort] },
      },
    },
  ];
  if (httpsHosts.length > 0) {
    rules.push({ tlsPassthrough: { hostnames: httpsHosts, ports: { numbers: [443] } } });
  }
  return rules;
}

const isPlainUrl = (url: URL, protocol: string | readonly string[], expectedPath?: string) =>
  (typeof protocol === "string" ? url.protocol === protocol : protocol.includes(url.protocol)) &&
  !url.username &&
  !url.password &&
  !url.search &&
  !url.hash &&
  (expectedPath === undefined || url.pathname === expectedPath);

// Actor callbacks use their immutable native Connector origin. The control
// plane's private HTTP backchannel is neither reachable nor admitted there.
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

function isLoopbackLocalhostHost(hostname: string) {
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

// Native Actors may reach only the immutable Connector binding's admitted TLS
// destinations. Never translate Git to a legacy internal HTTP Service or host.
export function substrateRepositoryCloneURL(
  repositoryURL: string,
  binding: unknown,
  environment: Record<string, string | undefined> = process.env,
) {
  const native = z
    .object({ connectorURL: z.url(), egressHosts: z.array(z.string()).default([]) })
    .parse(binding);
  const publicURL = environment["KABIRO_FORGEJO_PUBLIC_URL"];
  const actorURL = environment["KABIRO_FORGEJO_ACTOR_URL"];
  const apiURL = environment["KABIRO_FORGEJO_API_URL"];
  const cloneOrigin = actorURL || publicURL;
  if (!cloneOrigin || !apiURL)
    throw new Error("Native Git requires the configured Forge HTTPS origin");
  const connector = new URL(native.connectorURL);
  const forge = new URL(cloneOrigin);
  const repository = new URL(repositoryURL);
  if (
    !isPlainUrl(connector, "wss:", "/internal/runtime-connect") ||
    !isPlainUrl(forge, "https:", "/") ||
    isLoopbackLocalhostHost(connector.hostname) ||
    isLoopbackLocalhostHost(forge.hostname) ||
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
    parts.some((part) => !part || part === "." || part === ".." || /[/\\\0]/.test(part))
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

function assertPositiveGeneration(generation: number) {
  if (!Number.isSafeInteger(generation) || generation < 1)
    throw new Error("Generation must be positive");
}

function hmacToken(secret: string, payload: string, generation?: number) {
  if (!secret) throw new Error("Runtime connector secret is required");
  if (generation !== undefined) assertPositiveGeneration(generation);
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function runtimeIdentity(projectID: string, generation: number) {
  assertPositiveGeneration(generation);
  const digest = createHash("sha256").update(`${projectID}:${generation}`).digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.toString("hex");
  return {
    attemptID: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
  };
}

export const hashConnectorToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export const runtimePublicationToken = (secret: string, publicationID: string) =>
  hmacToken(secret, `kabiro-publication:${publicationID}`);

export function runtimeConnectorTokens(secret: string, attemptID: string, generation: number) {
  const derive = (role: "parent" | "child") =>
    hmacToken(secret, `kabiro-runtime-connector-v1:${attemptID}:${generation}:${role}`, generation);
  return { parent: derive("parent"), child: derive("child") };
}

export function runtimeProjectEntryToken(
  secret: string,
  attemptID: string,
  generation: number,
  container: string,
) {
  if (!secret) throw new Error("Runtime connector secret is required");
  assertPositiveGeneration(generation);
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(container))
    throw new Error("Invalid native Project container name");
  return hmacToken(
    secret,
    `kabiro-runtime-project-entry-v1:${attemptID}:${generation}:${container}`,
  );
}

export function runtimeProjectParentBootstrapToken(secret: string, projectID: string) {
  if (!secret) throw new Error("Runtime connector secret is required");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectID))
    throw new Error("Invalid native Project identity");
  return hmacToken(secret, `kabiro-project-parent-v2:${projectID}`);
}

export function runtimeProjectEntryTokenV2(secret: string, projectID: string, container: string) {
  if (!secret) throw new Error("Runtime connector secret is required");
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

/** One bounded window for a native Sandbox lifecycle step, shared by every observer of it. */
export const nativeLifecycleWindowMS = 420_000;
