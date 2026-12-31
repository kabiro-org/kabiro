import { workImagePackageOwner } from "#domain/project";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources } from "#domain/usage";

export const WORK_IMAGE_DOCKERFILE_PATH = ".kabiro/images/work/Dockerfile";
const DIGEST_PINNED_IMAGE_RE = /^[a-zA-Z0-9._:/-]+@sha256:[a-f0-9]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

const DEFAULT_KANIKO_EGRESS_HOSTS = [
  "index.docker.io",
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudflare.docker.com",
  "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com",
  "ghcr.io",
  "pkg-containers.githubusercontent.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "proxy.golang.org",
  "sum.golang.org",
  "crates.io",
  "static.crates.io",
  "deb.debian.org",
  "security.debian.org",
  "dl-cdn.alpinelinux.org",
  "api.nuget.org",
  "repo1.maven.org",
  "rubygems.org",
] as const;

export type WorkImageDestination = {
  registryHost: string;
  registryRoot: string;
  owner: string;
  imageName: string;
  tag: string;
  repository: string;
  taggedRef: string;
};

export function buildWorkImageDestination(
  forgePublicURL: string,
  projectID: string,
  commitSha: string,
  imageName = "work",
): WorkImageDestination {
  const url = new URL(forgePublicURL);
  if (url.protocol !== "https:")
    throw new Error("Configure an HTTPS Forgejo public origin before building work images.");
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(imageName))
    throw new Error("Work image name must be lowercase alphanumeric with hyphens.");
  const shortSha = commitSha.trim().slice(0, 12).toLowerCase();
  if (!/^[a-f0-9]{7,12}$/.test(shortSha))
    throw new Error("Commit SHA is required to tag a work image.");
  const owner = workImagePackageOwner(projectID);
  const registryHost = url.host;
  const registryRoot = url.origin;
  const tag = `work-${shortSha}`;
  const repository = `${registryHost}/${owner}/${imageName}`;
  return {
    registryHost,
    registryRoot,
    owner,
    imageName,
    tag,
    repository,
    taggedRef: `${repository}:${tag}`,
  };
}

export function kanikoBuildEgressHosts(projectEgressHosts: readonly string[] = []): string[] {
  return [...new Set([...DEFAULT_KANIKO_EGRESS_HOSTS, ...projectEgressHosts])];
}

export function renderKanikoBuildActorTemplate(input: {
  atespace: string;
  buildID: string;
  kanikoImage: string;
  workerSelector: Record<string, string>;
  destination: WorkImageDestination;
  archiveURL: string;
  registryUsername: string;
  registryPassword: string;
  dockerfilePath?: string | undefined;
  caPem?: string | undefined;
  resources?: ComputeSize | undefined;
  extraEnv?: ReadonlyArray<{ name: string; value: string }> | undefined;
}) {
  if (!DIGEST_PINNED_IMAGE_RE.test(input.kanikoImage))
    throw new Error("KABIRO_KANIKO_IMAGE must be an immutable @sha256 digest-pinned image.");
  const dockerfilePath = input.dockerfilePath ?? WORK_IMAGE_DOCKERFILE_PATH;
  const resources = input.resources ?? computeTierResources("medium", "workspace");
  const auth = Buffer.from(`${input.registryUsername}:${input.registryPassword}`).toString(
    "base64",
  );
  const dockerConfig = JSON.stringify({
    auths: { [input.destination.registryHost]: { auth } },
  });
  const script = [
    "set -eu",
    "mkdir -p /kaniko/.docker /tmp/ctx /tmp/kaniko-cache",
    'printf "%s" "$KABIRO_KANIKO_DOCKER_CONFIG" > /kaniko/.docker/config.json',
    "chmod 0600 /kaniko/.docker/config.json",
    ...(input.caPem
      ? ['printf "\\n%s\\n" "$KABIRO_CA_PEM" >> /kaniko/ssl/certs/ca-certificates.crt']
      : []),
    'wget -q --header="Authorization: Basic $KABIRO_ARCHIVE_BASIC" -O /tmp/context.tar.gz "$KABIRO_ARCHIVE_URL"',
    "tar -xzf /tmp/context.tar.gz --strip-components=1 -C /tmp/ctx",
    "rm -f /tmp/context.tar.gz",
    "unset KABIRO_KANIKO_DOCKER_CONFIG KABIRO_ARCHIVE_BASIC KABIRO_ARCHIVE_URL KABIRO_CA_PEM",
    `exec /kaniko/executor --context=dir:///tmp/ctx --dockerfile="/tmp/ctx/${dockerfilePath}" --destination="${input.destination.taggedRef}" --digest-file=/tmp/kaniko-digest --cache=true --cache-dir=/tmp/kaniko-cache --snapshot-mode=redo --use-new-run --cleanup`,
  ].join("\n");

  return {
    metadata: {
      atespace: input.atespace,
      name: `work-image-${input.buildID.replaceAll("-", "").slice(0, 24)}`,
    },
    workerSelector: { matchLabels: { ...input.workerSelector } },
    resources: {
      limits: {
        cpuMillicores: String(resources.cpuMilli),
        memoryBytes: String(resources.memoryMiB * 1024 ** 2),
      },
    },
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
    },
    containers: [
      {
        name: "kaniko",
        image: input.kanikoImage,
        command: ["/busybox/sh", "-c", script],
        env: [
          ...(input.extraEnv ?? []),
          { name: "DOCKER_CONFIG", value: "/kaniko/.docker" },
          { name: "KABIRO_KANIKO_DOCKER_CONFIG", value: dockerConfig },
          { name: "KABIRO_ARCHIVE_URL", value: input.archiveURL },
          { name: "KABIRO_ARCHIVE_BASIC", value: auth },
          ...(input.caPem ? [{ name: "KABIRO_CA_PEM", value: input.caPem }] : []),
        ],
        securityContext: {
          capabilities: {
            drop: ["ALL"],
            add: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"],
          },
        },
        volumeMounts: [],
      },
    ],
    volumes: [],
  };
}

export async function readForgejoOciDigest(
  destination: WorkImageDestination,
  credentials: { username: string; password: string },
  fetchFn: typeof fetch = fetch,
  readbackRoot?: string | undefined,
): Promise<string> {
  const root = (readbackRoot || destination.registryRoot).replace(/\/+$/, "");
  const basic = Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64");
  const scope = encodeURIComponent(`repository:${destination.owner}/${destination.imageName}:pull`);
  const tokenRes = await fetchFn(`${root}/v2/token?service=container_registry&scope=${scope}`, {
    headers: { authorization: `Basic ${basic}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenRes.ok) {
    await tokenRes.body?.cancel().catch(() => undefined);
    throw new Error(`Registry token exchange failed (${tokenRes.status}).`);
  }
  const tokenJson = (await tokenRes.json()) as { token?: unknown };
  if (typeof tokenJson.token !== "string" || !tokenJson.token)
    throw new Error("Registry token exchange returned no bearer token.");

  const accept =
    "application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json";
  const manifestRes = await fetchFn(
    `${root}/v2/${destination.owner}/${destination.imageName}/manifests/${destination.tag}`,
    {
      headers: { authorization: `Bearer ${tokenJson.token}`, accept },
      signal: AbortSignal.timeout(15_000),
    },
  );
  const digest = manifestRes.headers.get("docker-content-digest")?.trim() ?? "";
  await manifestRes.body?.cancel().catch(() => undefined);
  if (!manifestRes.ok || !SHA256_DIGEST_RE.test(digest))
    throw new Error("Built work image digest could not be confirmed from Forgejo registry.");
  return digest;
}

export function pinWorkImageDigestInSystemContract(
  systemJsonRaw: string | null,
  imageRepository: string,
  digest: string,
): string {
  if (!SHA256_DIGEST_RE.test(digest))
    throw new Error("Work image pin requires an immutable sha256 digest.");
  const pinnedRef = `${imageRepository}@${digest}`;
  const existing: Partial<SystemContract> = systemJsonRaw
    ? parseSystemContract(systemJsonRaw)
    : { version: 1 };
  const existingRuntime = existing.runtime;
  const containers = existingRuntime?.containers ?? [];
  const hasWork = containers.some((c) => c.name === "work");
  const nextContainers = hasWork
    ? containers.map((c) => (c.name === "work" ? { ...c, image: pinnedRef } : c))
    : [
        {
          name: "work",
          image: pinnedRef,
          volumeMounts: [{ name: "source", mountPath: "/workspace" }],
        },
        ...containers,
      ];
  const volumes = existingRuntime?.volumes ?? [];
  const nextVolumes = volumes.some((v) => v.name === "source")
    ? volumes
    : [{ name: "source", durableDir: {} }, ...volumes];

  const updated = {
    ...existing,
    version: 1 as const,
    runtime: {
      ...(existingRuntime ?? {}),
      containers: nextContainers,
      volumes: nextVolumes,
    },
  };
  parseSystemContract(JSON.stringify(updated));
  return `${JSON.stringify(updated, null, 2)}\n`;
}
