import { z } from "zod";
import imagePins from "../../../../../deploy/helm/kabiro/image-pins.json";
import { inClusterKubernetesRequest } from "../../../../../scripts/kubernetes/kubernetes-api";
import { CommandError } from "../../shared/command-error";

const PINS = imagePins as Record<string, string>;
const SAFE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,61}$/;
const SAFE_IMAGE_NAME = /^[a-z][a-z0-9-]{0,61}$/;
const SAFE_SHA = /^[0-9a-f]{40,64}$/;
const OCI_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export type ProjectImageBuildResult = {
  imageRef: string;
  digest: string;
  jobName: string;
};

async function waitForBuildJob(namespace: string, jobName: string): Promise<boolean> {
  const deadline = Date.now() + 900_000;
  const path = `/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}/jobs/${encodeURIComponent(jobName)}`;
  const statusSchema = z.object({
    status: z
      .object({ succeeded: z.number().optional(), failed: z.number().optional() })
      .optional(),
  });
  while (Date.now() < deadline) {
    const res = await inClusterKubernetesRequest("GET", path);
    if (res.status >= 200 && res.status < 300) {
      const job = statusSchema.parse(JSON.parse(res.body));
      if ((job.status?.succeeded ?? 0) > 0) return true;
      if ((job.status?.failed ?? 0) > 0) return false;
    }
    await Bun.sleep(2_000);
  }
  return false;
}

async function resolveRegistryDigest(input: {
  forgeApiURL: string;
  forgeOwner: string;
  repoName: string;
  tag: string;
  forgeToken: string;
}): Promise<string> {
  // Query Forgejo over the internal cluster-local service to avoid self-signed
  // public CA or *.localhost loopback issues inside Pods.
  const origin = new URL(input.forgeApiURL).origin;
  const repo = `${input.forgeOwner.toLowerCase()}/${input.repoName.toLowerCase()}`;
  const basicAuth = Buffer.from(`${input.forgeOwner}:${input.forgeToken}`).toString("base64");
  const manifestUrl = `${origin}/v2/${repo}/manifests/${encodeURIComponent(input.tag)}`;

  // Forgejo's OCI registry uses the standard Docker/OCI Bearer token exchange.
  const tokenRes = await fetch(
    `${origin}/v2/token?service=container_registry&scope=${encodeURIComponent(`repository:${repo}:pull`)}`,
    {
      headers: { authorization: `Basic ${basicAuth}` },
      signal: AbortSignal.timeout(15_000),
    },
  ).catch(() => null);
  let authorization = `Basic ${basicAuth}`;
  if (tokenRes?.ok) {
    const tokenBody = (await tokenRes.json().catch(() => null)) as {
      token?: unknown;
      access_token?: unknown;
    } | null;
    const bearer =
      typeof tokenBody?.token === "string"
        ? tokenBody.token
        : typeof tokenBody?.access_token === "string"
          ? tokenBody.access_token
          : "";
    if (bearer) authorization = `Bearer ${bearer}`;
  } else {
    await tokenRes?.body?.cancel();
  }

  const res = await fetch(manifestUrl, {
    method: "HEAD",
    headers: { authorization, accept: OCI_ACCEPT },
    signal: AbortSignal.timeout(15_000),
  });
  await res.body?.cancel();
  const digest = res.headers.get("docker-content-digest")?.trim() ?? "";
  if (!res.ok || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new CommandError(
      "conflict",
      `Could not verify built image digest in Forgejo registry (HTTP ${res.status}).`,
    );
  }
  return digest;
}

function buildkitRegistryConfig(input: {
  pushHost: string;
  useInternalHttp: boolean;
  registryCASecret: string;
}): string {
  if (input.useInternalHttp) {
    return `[registry."${input.pushHost}"]\n  http = true\n`;
  }
  if (input.registryCASecret) {
    return `[registry."${input.pushHost}"]\n  ca = ["/etc/buildkit/ca.crt"]\n`;
  }
  return "";
}

/**
 * Runs a lean, on-demand rootless BuildKit Kubernetes Job (0 MB idle RAM) to
 * build a project's `.kabiro/images/<name>/Dockerfile`, pushes into the
 * internal Forgejo OCI registry, and returns the exact `@sha256:` image ref.
 */
export async function buildProjectImageInCluster(input: {
  namespace: string;
  release: string;
  forgeOwner: string;
  repoName: string;
  commitSha: string;
  imageName: string;
  forgeApiURL: string;
  forgePublicURL: string;
  forgeToken: string;
  architecture: "arm64" | "amd64";
  registryCASecret?: string | undefined;
}): Promise<ProjectImageBuildResult> {
  if (
    !SAFE_IMAGE_NAME.test(input.imageName) ||
    !SAFE_NAME.test(input.repoName) ||
    !SAFE_NAME.test(input.forgeOwner)
  )
    throw new CommandError("invalid", "Invalid project, owner, or image name for build.");
  if (!SAFE_SHA.test(input.commitSha))
    throw new CommandError("invalid", "Invalid commit SHA for image build.");

  const buildkitImage = PINS["buildkit"];
  if (!buildkitImage)
    throw new CommandError("unavailable", "Rootless BuildKit image is not configured.");

  const publicRegistryHost = new URL(input.forgePublicURL).host;
  const internalRegistryHost = new URL(input.forgeApiURL).host;
  const gitBase = new URL(input.forgeApiURL).origin;
  const useInternalHttp =
    publicRegistryHost.endsWith(".localhost") || publicRegistryHost === "localhost";
  const pushHost = useInternalHttp ? internalRegistryHost : publicRegistryHost;
  const shortSha = input.commitSha.slice(0, 12);
  const tag = `${input.imageName}-${shortSha}`;
  const repoPath = `${input.forgeOwner.toLowerCase()}/${input.repoName.toLowerCase()}`;
  const pushRef = `${pushHost}/${repoPath}:${tag}`;
  const publicRepo = `${publicRegistryHost}/${repoPath}`;
  const nonce = crypto.randomUUID().slice(0, 6);
  const jobName =
    `${input.release}-img-${input.imageName.slice(0, 10)}-${shortSha.slice(0, 6)}-${nonce}`
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .slice(0, 63)
      .replace(/-+$/, "");

  const dockerfilePath = `.kabiro/images/${input.imageName}/Dockerfile`;
  const authB64 = Buffer.from(`${input.forgeOwner}:${input.forgeToken}`).toString("base64");
  const dockerConfigJson = JSON.stringify({ auths: { [pushHost]: { auth: authB64 } } });
  const registryCASecret = input.registryCASecret?.trim() || "";
  const buildkitToml = buildkitRegistryConfig({ pushHost, useInternalHttp, registryCASecret });

  const volumes: Record<string, unknown>[] = [{ name: "tmp", emptyDir: { sizeLimit: "4Gi" } }];
  const volumeMounts: Record<string, unknown>[] = [{ name: "tmp", mountPath: "/tmp" }];
  if (!useInternalHttp && registryCASecret) {
    volumes.push({
      name: "registry-ca",
      secret: { secretName: registryCASecret, items: [{ key: "ca.crt", path: "ca.crt" }] },
    });
    volumeMounts.push({ name: "registry-ca", mountPath: "/etc/buildkit", readOnly: true });
  }

  const jobManifest = {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: jobName,
      namespace: input.namespace,
      labels: {
        "app.kubernetes.io/name": "kabiro",
        "app.kubernetes.io/instance": input.release,
        "app.kubernetes.io/component": "image-builder",
      },
    },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 60,
      activeDeadlineSeconds: 900,
      template: {
        metadata: {
          labels: {
            "app.kubernetes.io/instance": input.release,
            "app.kubernetes.io/component": "image-builder",
          },
          annotations: {
            "container.apparmor.security.beta.kubernetes.io/buildkit": "unconfined",
          },
        },
        spec: {
          restartPolicy: "Never",
          automountServiceAccountToken: false,
          securityContext: {
            runAsUser: 1000,
            runAsGroup: 1000,
            runAsNonRoot: true,
            seccompProfile: { type: "Unconfined" },
          },
          containers: [
            {
              name: "buildkit",
              image: buildkitImage,
              env: [
                { name: "DOCKER_CONFIG", value: "/tmp/docker-config" },
                {
                  name: "BUILDKITD_FLAGS",
                  value: buildkitToml
                    ? "--oci-worker-no-process-sandbox --config /tmp/buildkitd.toml"
                    : "--oci-worker-no-process-sandbox",
                },
                { name: "KABIRO_BUILDKIT_TOML", value: buildkitToml },
                { name: "KABIRO_DOCKER_CONFIG_JSON", value: dockerConfigJson },
                {
                  name: "KABIRO_GIT_CONTEXT",
                  value: `${gitBase}/${input.forgeOwner}/${input.repoName}.git#${input.commitSha}`,
                },
                { name: "KABIRO_GIT_TOKEN", value: input.forgeToken },
                { name: "KABIRO_DOCKERFILE", value: dockerfilePath },
                { name: "KABIRO_PLATFORM", value: `linux/${input.architecture}` },
                { name: "KABIRO_TARGET_REF", value: pushRef },
              ],
              command: [
                "sh",
                "-ec",
                `mkdir -p "$DOCKER_CONFIG" /tmp/out
printf '%s' "$KABIRO_DOCKER_CONFIG_JSON" > "$DOCKER_CONFIG/config.json"
chmod 0600 "$DOCKER_CONFIG/config.json"
if [ -n "$KABIRO_BUILDKIT_TOML" ]; then
  printf '%s' "$KABIRO_BUILDKIT_TOML" > /tmp/buildkitd.toml
fi
buildctl-daemonless.sh build \
  --frontend dockerfile.v0 \
  --opt context="$KABIRO_GIT_CONTEXT" \
  --opt filename="$KABIRO_DOCKERFILE" \
  --opt platform="$KABIRO_PLATFORM" \
  --secret id=GIT_AUTH_TOKEN,env=KABIRO_GIT_TOKEN \
  --output "type=image,name=$KABIRO_TARGET_REF,push=true" \
  --metadata-file /tmp/out/meta.json`,
              ],
              resources: {
                requests: { cpu: "250m", memory: "512Mi" },
                limits: { cpu: "2", memory: "2Gi" },
              },
              volumeMounts,
            },
          ],
          volumes,
        },
      },
    },
  };

  const created = await inClusterKubernetesRequest(
    "POST",
    `/apis/batch/v1/namespaces/${encodeURIComponent(input.namespace)}/jobs`,
    jobManifest,
    { timeoutMS: 15_000 },
  );
  if (created.status < 200 || created.status >= 300) {
    throw new CommandError(
      "unavailable",
      `Could not start on-demand image build Job (HTTP ${created.status}).`,
    );
  }

  let succeeded = false;
  try {
    succeeded = await waitForBuildJob(input.namespace, jobName);
  } finally {
    // Actively scrub finished Job spec (and its ephemeral credentials) immediately.
    await inClusterKubernetesRequest(
      "DELETE",
      `/apis/batch/v1/namespaces/${encodeURIComponent(input.namespace)}/jobs/${encodeURIComponent(jobName)}?propagationPolicy=Background`,
    ).catch(() => undefined);
  }

  if (!succeeded) {
    throw new CommandError(
      "conflict",
      `On-demand image build Job "${jobName}" failed for ${dockerfilePath}.`,
    );
  }

  const digest = await resolveRegistryDigest({
    forgeApiURL: input.forgeApiURL,
    forgeOwner: input.forgeOwner,
    repoName: input.repoName,
    tag,
    forgeToken: input.forgeToken,
  });
  return { imageRef: `${publicRepo}@${digest}`, digest, jobName };
}
