import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { workImagePackageOwner } from "#domain/project";
import { parseSystemContract, type SystemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources } from "#domain/usage";

const gzipAsync = promisify(gzip);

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
  "gcr.io",
  "pkg.dev",
  "quay.io",
  "mcr.microsoft.com",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "bun.sh",
  "nodejs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "proxy.golang.org",
  "sum.golang.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "sh.rustup.rs",
  "static.rust-lang.org",
  "deb.debian.org",
  "security.debian.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "dl-cdn.alpinelinux.org",
  "cdn.alpinelinux.org",
  "api.nuget.org",
  "repo1.maven.org",
  "rubygems.org",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "raw.githubusercontent.com",
  "storage.googleapis.com",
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

export const MAX_WORKSPACE_CONTEXT_BYTES = 8 * 1024 * 1024;
const SAFE_CONTEXT_PATH_RE = /^[A-Za-z0-9._/@+-]+$/;

export function sanitizeContextPath(raw: string): string | null {
  const clean = raw.replace(/^\/+/, "").replace(/^\.\//, "");
  if (!clean || clean.length > 90 || clean.includes("..") || !SAFE_CONTEXT_PATH_RE.test(clean))
    return null;
  return clean;
}

export function extractDockerfileCopyPaths(dockerfile: string): string[] {
  const paths = new Set<string>();
  for (const rawLine of dockerfile.split("\n")) {
    const line = rawLine.trim();
    if (!/^(?:COPY|ADD)\s+/i.test(line)) continue;
    const tokens = line
      .replace(/^(?:COPY|ADD)\s+/i, "")
      .split(/\s+/)
      .filter((t) => t && !t.startsWith("--"));
    // Last token is destination in container; preceding tokens are source paths in build context.
    for (const src of tokens.slice(0, -1)) {
      const safe = sanitizeContextPath(src);
      if (safe && !safe.includes("*")) paths.add(safe);
    }
  }
  return [...paths];
}

export async function createContextTarGz(
  files: ReadonlyArray<{ path: string; content: Uint8Array }>,
): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const blocks: Uint8Array[] = [];
  let totalRaw = 0;
  for (const file of files) {
    const safe = sanitizeContextPath(file.path);
    if (!safe) throw new Error(`Invalid work-image context path: ${file.path}`);
    totalRaw += file.content.byteLength;
    if (totalRaw > MAX_WORKSPACE_CONTEXT_BYTES)
      throw new Error("Work-image workspace build context exceeds 8 MiB limit.");
    const entryName = `ctx/${safe}`;
    const header = new Uint8Array(512);
    header.set(enc.encode(entryName).subarray(0, 100), 0);
    header.set(enc.encode("0000644\0"), 100);
    header.set(enc.encode("0000000\0"), 108);
    header.set(enc.encode("0000000\0"), 116);
    header.set(enc.encode(`${file.content.byteLength.toString(8).padStart(11, "0")}\0`), 124);
    header.set(
      enc.encode(
        `${Math.floor(Date.now() / 1000)
          .toString(8)
          .padStart(11, "0")}\0`,
      ),
      136,
    );
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    header.set(enc.encode("ustar\0"), 257);
    header.set(enc.encode("00"), 263);
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i] ?? 0;
    header.set(enc.encode(`${checksum.toString(8).padStart(6, "0")}\0 `), 148);
    blocks.push(header);
    if (file.content.byteLength > 0) {
      const padded = new Uint8Array(Math.ceil(file.content.byteLength / 512) * 512);
      padded.set(file.content);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  const totalLen = blocks.reduce((sum, b) => sum + b.byteLength, 0);
  const tar = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of blocks) {
    tar.set(b, offset);
    offset += b.byteLength;
  }
  return new Uint8Array(await gzipAsync(tar));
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
  archiveBasicAuth?: string | undefined;
  registryUsername: string;
  registryPassword: string;
  dockerfilePath?: string | undefined;
  caPem?: string | undefined;
  callbackURL?: string | undefined;
  callbackToken?: string | undefined;
  resources?: ComputeSize | undefined;
  extraEnv?: ReadonlyArray<{ name: string; value: string }> | undefined;
}) {
  if (!DIGEST_PINNED_IMAGE_RE.test(input.kanikoImage))
    throw new Error("KABIRO_KANIKO_IMAGE must be an immutable @sha256 digest-pinned image.");
  const dockerfilePath = input.dockerfilePath ?? WORK_IMAGE_DOCKERFILE_PATH;
  const baseResources = input.resources ?? computeTierResources("medium", "workspace");
  // Kaniko unpacks and snapshots container rootfs trees (--compressed-caching=false keeps RAM
  // lean). Grant at least 2 vCPU / 3 GiB RAM so builds run fast alongside active workspaces on
  // compact dev workers while scaling up automatically with larger ComputeSize tiers.
  const resources = {
    cpuMilli: Math.max(baseResources.cpuMilli, 2_000),
    memoryMiB: Math.max(baseResources.memoryMiB, 3_072),
  };
  const auth = Buffer.from(`${input.registryUsername}:${input.registryPassword}`).toString(
    "base64",
  );
  const archiveAuth = input.archiveBasicAuth ?? auth;
  const dockerConfig = JSON.stringify({
    auths: { [input.destination.registryHost]: { auth } },
  });
  const script = [
    "set -u",
    "mkdir -p /kaniko/.docker /kaniko/.work/ctx /kaniko/.work/cache",
    // Preserve busybox inside /kaniko/.work (protected from Kaniko rootfs unpacking) so post-build
    // logging and the completion callback remain available regardless of base-image filesystem layout.
    "cp /busybox/busybox /kaniko/.work/busybox && chmod +x /kaniko/.work/busybox",
    'printf "%s" "$KABIRO_KANIKO_DOCKER_CONFIG" > /kaniko/.docker/config.json',
    "chmod 0600 /kaniko/.docker/config.json",
    ...(input.caPem
      ? ['printf "\\n%s\\n" "$KABIRO_CA_PEM" >> /kaniko/ssl/certs/ca-certificates.crt']
      : []),
    "rc=0",
    "(",
    "  set -eu",
    '  /kaniko/.work/busybox wget -q --header="Authorization: Basic $KABIRO_ARCHIVE_BASIC" -O /kaniko/.work/context.tar.gz "$KABIRO_ARCHIVE_URL"',
    "  /kaniko/.work/busybox tar -xzf /kaniko/.work/context.tar.gz --strip-components=1 -C /kaniko/.work/ctx",
    "  /kaniko/.work/busybox rm -f /kaniko/.work/context.tar.gz",
    "  unset KABIRO_KANIKO_DOCKER_CONFIG KABIRO_ARCHIVE_BASIC KABIRO_ARCHIVE_URL KABIRO_CA_PEM KABIRO_CALLBACK_URL KABIRO_CALLBACK_TOKEN",
    `  /kaniko/executor --context=dir:///kaniko/.work/ctx --dockerfile="/kaniko/.work/ctx/${dockerfilePath}" --destination="${input.destination.taggedRef}" --digest-file=/kaniko/.work/digest --cache=true --cache-dir=/kaniko/.work/cache --compressed-caching=false --snapshot-mode=redo --use-new-run`,
    ") > /kaniko/.work/kaniko.log 2>&1 || rc=$?",
    "/kaniko/.work/busybox cat /kaniko/.work/kaniko.log >&2 || true",
    'digest=""',
    '[ -f /kaniko/.work/digest ] && digest="$(/kaniko/.work/busybox tr -d "\\r\\n" < /kaniko/.work/digest)"',
    "/kaniko/.work/busybox tail -c 8192 /kaniko/.work/kaniko.log > /kaniko/.work/tail.log 2>/dev/null || : > /kaniko/.work/tail.log",
    ...(input.callbackURL && input.callbackToken
      ? [
          '/kaniko/.work/busybox wget -q -O /dev/null --header="Authorization: Bearer $KABIRO_CALLBACK_TOKEN" --header="X-Kabiro-Exit-Code: $rc" --header="X-Kabiro-Digest: $digest" --header="Content-Type: text/plain; charset=utf-8" --post-file=/kaniko/.work/tail.log "$KABIRO_CALLBACK_URL" || true',
        ]
      : []),
    'exit "$rc"',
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
          { name: "KABIRO_ARCHIVE_BASIC", value: archiveAuth },
          ...(input.caPem ? [{ name: "KABIRO_CA_PEM", value: input.caPem }] : []),
          ...(input.callbackURL && input.callbackToken
            ? [
                { name: "KABIRO_CALLBACK_URL", value: input.callbackURL },
                { name: "KABIRO_CALLBACK_TOKEN", value: input.callbackToken },
              ]
            : []),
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
