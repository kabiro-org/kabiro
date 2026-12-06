import { buildRunnerShellScript } from "./pulumi-output";
import { DEFAULT_DEADLINE_SECONDS } from "./pulumi-types";

type PodVolumes = {
  volumeMounts: Array<Record<string, unknown>>;
  volumes: Array<Record<string, unknown>>;
};

function buildPodVolumes(
  secretName: string,
  hasFiles: boolean,
  needsOidcProjection: boolean,
  oidcAudience?: string,
): PodVolumes {
  const volumeMounts: Array<Record<string, unknown>> = [
    { name: "tmp", mountPath: "/tmp" },
    { name: "home", mountPath: "/home/pulumi" },
  ];
  const volumes: Array<Record<string, unknown>> = [
    { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
    { name: "home", emptyDir: { sizeLimit: "512Mi" } },
  ];

  if (hasFiles) {
    volumeMounts.push({ name: "deploy-files", mountPath: "/run/kabiro-deploy", readOnly: true });
    volumes.push({
      name: "deploy-files",
      secret: { secretName: `${secretName}-files`, defaultMode: 0o400 },
    });
  }

  if (needsOidcProjection) {
    volumeMounts.push({
      name: "oidc-token",
      mountPath: "/var/run/secrets/kabiro-oidc",
      readOnly: true,
    });
    volumes.push({
      name: "oidc-token",
      projected: {
        sources: [
          {
            serviceAccountToken: {
              audience: oidcAudience ?? "sts.amazonaws.com",
              expirationSeconds: 900,
              path: "token",
            },
          },
        ],
      },
    });
  }

  return { volumeMounts, volumes };
}

function buildRunnerPodManifest(input: {
  podName: string;
  namespace: string;
  secretName: string;
  image: string;
  script: string;
  labels: Record<string, string>;
  volumeMounts: Array<Record<string, unknown>>;
  volumes: Array<Record<string, unknown>>;
}): Record<string, unknown> {
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: input.podName, namespace: input.namespace, labels: input.labels },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: DEFAULT_DEADLINE_SECONDS,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostNetwork: false,
      hostPID: false,
      hostIPC: false,
      shareProcessNamespace: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [
        {
          name: "pulumi-runner",
          image: input.image,
          imagePullPolicy: "IfNotPresent",
          command: ["/bin/sh", "-c", input.script],
          env: [
            { name: "HOME", value: "/home/pulumi" },
            { name: "PULUMI_HOME", value: "/home/pulumi/.pulumi" },
            { name: "NPM_CONFIG_CACHE", value: "/tmp/.npm" },
            { name: "XDG_CONFIG_HOME", value: "/home/pulumi/.config" },
            { name: "XDG_CACHE_HOME", value: "/tmp/.cache" },
          ],
          envFrom: [{ secretRef: { name: input.secretName } }],
          securityContext: {
            readOnlyRootFilesystem: true,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "250m", memory: "512Mi" },
            limits: { cpu: "2", memory: "2Gi" },
          },
          volumeMounts: input.volumeMounts,
        },
      ],
      volumes: input.volumes,
    },
  };
}

/**
 * Renders hardened, zero-privilege ephemeral Namespace + Secret + Pod manifests
 * for an isolated Pulumi TypeScript execution run.
 */
export function renderDeployRunnerPodResources(input: {
  promotionId: string;
  projectId: string;
  targetId: string;
  image: string;
  mode: "plan" | "apply";
  commitSha: string;
  workingDir: string;
  stackName: string;
  repositoryCloneUrl: string;
  env: Record<string, string>;
  files: Record<string, string>;
  stackConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  secretConfigEntries?: ReadonlyArray<{ key: string; envVar: string }>;
  needsOidcProjection: boolean;
  oidcAudience?: string;
}) {
  const shortId = input.promotionId
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .slice(0, 12);
  const namespace = `kabiro-deploy-${input.mode}-${shortId}`;
  const secretName = `deploy-creds-${shortId}`;
  const podName = `pulumi-${input.mode}-${shortId}`;

  const labels = {
    "app.kubernetes.io/managed-by": "kabiro",
    "kabiro.dev/component": "deploy-runner",
    "kabiro.dev/project-id": input.projectId,
    "kabiro.dev/target-id": input.targetId,
    "kabiro.dev/promotion-id": input.promotionId,
  };

  const script = buildRunnerShellScript({
    mode: input.mode,
    commitSha: input.commitSha,
    workingDir: input.workingDir,
    stackName: input.stackName,
    ...(input.stackConfigEntries ? { stackConfigEntries: input.stackConfigEntries } : {}),
    ...(input.secretConfigEntries ? { secretConfigEntries: input.secretConfigEntries } : {}),
  });

  const secretStringData: Record<string, string> = {
    ...input.env,
    KABIRO_REPO_CLONE_URL: input.repositoryCloneUrl,
  };
  const fileSecretData: Record<string, string> = { ...input.files };
  const hasFiles = Object.keys(fileSecretData).length > 0;
  const { volumeMounts, volumes } = buildPodVolumes(
    secretName,
    hasFiles,
    input.needsOidcProjection,
    input.oidcAudience,
  );

  const manifests: Array<Record<string, unknown>> = [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace, labels } },
    {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: secretName, namespace, labels },
      type: "Opaque",
      stringData: secretStringData,
    },
  ];

  if (hasFiles) {
    manifests.push({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: `${secretName}-files`, namespace, labels },
      type: "Opaque",
      stringData: fileSecretData,
    });
  }

  manifests.push(
    buildRunnerPodManifest({
      podName,
      namespace,
      secretName,
      image: input.image,
      script,
      labels,
      volumeMounts,
      volumes,
    }),
  );

  return { namespace, podName, secretName, manifests };
}
