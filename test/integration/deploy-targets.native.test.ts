import { expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import type { createForgejoClient } from "#forge/forge";
import { runEnvironmentCommand } from "#runtime-kubernetes/command";
import { kubernetesConnectionEnvironment } from "#runtime-kubernetes/config";
import type { KubernetesRESTResult } from "#runtime-kubernetes/kubernetes-api";
import { createDeployTargetsController } from "../../apps/kabiro/src/coding/deploy-targets/controller";
import type { StoredDeployTargetSecret } from "../../apps/kabiro/src/coding/deploy-targets/openbao";
import { createPulumiDeployRunner } from "../../apps/kabiro/src/coding/deploy-targets/pulumi-runner";
import imagePins from "../../deploy/helm/kabiro/image-pins.json";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";

const KUBECTL_ENV = kubernetesConnectionEnvironment();
const SECRET_PROBE_VALUE = "sk_native_proof_99887766";

async function runKubectl(context: string, args: string[], stdin?: string) {
  return runEnvironmentCommand(
    ["kubectl", "--context", context, "--request-timeout=15s", ...args],
    KUBECTL_ENV,
    { timeoutMS: 30_000, outputBytes: 4 * 1024 * 1024 },
    stdin,
  );
}

function createKubectlKubernetesRequest(context: string) {
  return async (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<KubernetesRESTResult> => {
    if (method === "POST") {
      const payload = typeof body === "string" ? body : JSON.stringify(body);
      const res = await runKubectl(context, ["create", "--raw", path, "-f", "-"], payload);
      if (res.exitCode === 0) return { status: 201, body: res.stdout };
      return { status: /AlreadyExists/i.test(res.stderr) ? 409 : 500, body: res.stderr };
    }
    if (method === "GET") {
      const res = await runKubectl(context, ["get", "--raw", path]);
      if (res.exitCode === 0) return { status: 200, body: res.stdout };
      return { status: /NotFound|not found/i.test(res.stderr) ? 404 : 500, body: res.stderr };
    }
    if (method === "DELETE") {
      const nsMatch = /^\/api\/v1\/namespaces\/([a-z0-9-]+)$/.exec(path);
      if (nsMatch?.[1]) {
        const res = await runKubectl(context, [
          "delete",
          "namespace",
          nsMatch[1],
          "--wait=false",
          "--ignore-not-found=true",
        ]);
        return { status: res.exitCode === 0 ? 200 : 500, body: res.stdout || res.stderr };
      }
      const res = await runKubectl(context, ["delete", "--raw", path]);
      return { status: res.exitCode === 0 ? 200 : 404, body: res.stdout || res.stderr };
    }
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const res = await runKubectl(context, ["patch", "--raw", path, "-f", "-"], payload);
    return { status: res.exitCode === 0 ? 200 : 500, body: res.stdout || res.stderr };
  };
}

function buildGitFixtureScript(): string {
  const serverJs = `
const repo = "/tmp/repo.git";
function pktLine(str) {
  return (str.length + 4).toString(16).padStart(4, "0") + str;
}
Bun.serve({
  port: 8080,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      return new Response(await Bun.file("/tmp/commit.sha").text());
    }
    if (url.pathname === "/repo.git/info/refs" && url.searchParams.get("service") === "git-upload-pack") {
      const proc = Bun.spawn(["git", "upload-pack", "--stateless-rpc", "--advertise-refs", repo]);
      const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      const head = new TextEncoder().encode(pktLine("# service=git-upload-pack\\n") + "0000");
      const combined = new Uint8Array(head.length + out.length);
      combined.set(head, 0);
      combined.set(out, head.length);
      return new Response(combined, {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      });
    }
    if (url.pathname === "/repo.git/git-upload-pack" && req.method === "POST") {
      const body = new Uint8Array(await req.arrayBuffer());
      const proc = Bun.spawn(["git", "upload-pack", "--stateless-rpc", repo], {
        stdin: body,
        stdout: "pipe",
      });
      const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
      await proc.exited;
      return new Response(out, {
        headers: { "content-type": "application/x-git-upload-pack-result" },
      });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log("GIT_HTTP_READY");
`;

  const indexJs = `
const pulumi = require("@pulumi/pulumi");
const cfg = new pulumi.Config();
const provider = {
  async create(inputs) { return { id: "native-app-1", outs: inputs }; },
  async update(_id, _olds, news) { return { outs: news }; },
  async delete() {},
};
class NativeApp extends pulumi.dynamic.Resource {
  constructor(name, args, opts) { super(provider, name, args, opts); }
}
if (process.env.KABIRO_TARGET_SECRET_API_SECRET) {
  console.log("SECRET_PROBE=" + process.env.KABIRO_TARGET_SECRET_API_SECRET);
}
new NativeApp("native-app", {
  releaseVersion: cfg.get("releaseVersion") || "v1.0.0",
  hasSecret: Boolean(process.env.KABIRO_TARGET_SECRET_API_SECRET),
});
exports.serviceUrl = "https://native-proof.kabiro.example";
exports.releaseVersion = cfg.get("releaseVersion") || "v1.0.0";
`;

  return [
    "set -euo pipefail",
    "mkdir -p /tmp/work/infra /tmp/repo.git",
    "git init --bare -q /tmp/repo.git",
    "git -C /tmp/repo.git config uploadpack.allowAnySHA1InWant true",
    "git -C /tmp/repo.git config uploadpack.allowTipSHA1InWant true",
    "git init -q /tmp/work",
    'git -C /tmp/work config user.email "native@kabiro.test"',
    'git -C /tmp/work config user.name "Kabiro Native"',
    `cat > /tmp/work/infra/Pulumi.yaml <<'YAML'\nname: kabiro-native-proof\nruntime: nodejs\nYAML`,
    `cat > /tmp/work/infra/package.json <<'JSON'\n{"name":"kabiro-native-proof","private":true,"main":"index.js","dependencies":{"@pulumi/pulumi":"^3.0.0"}}\nJSON`,
    `cat > /tmp/work/infra/index.js <<'JS'\n${indexJs.trim()}\nJS`,
    "git -C /tmp/work add .",
    'git -C /tmp/work commit -q -m "Add Pulumi native proof stack"',
    "git -C /tmp/work push -q /tmp/repo.git HEAD:refs/heads/main",
    "git -C /tmp/work rev-parse HEAD > /tmp/commit.sha",
    'echo "COMMIT_SHA=$(cat /tmp/commit.sha)"',
    `cat > /tmp/server.js <<'SERVERJS'\n${serverJs.trim()}\nSERVERJS`,
    "exec bun /tmp/server.js",
  ].join("\n");
}

async function startInClusterGitFixture(context: string, image: string) {
  const shortId = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const namespace = `kabiro-deploy-fixture-${shortId}`;
  const manifests = [
    { apiVersion: "v1", kind: "Namespace", metadata: { name: namespace } },
    {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name: "git-fixture", namespace, labels: { app: "git-fixture" } },
      spec: {
        restartPolicy: "Never",
        automountServiceAccountToken: false,
        securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
        containers: [
          {
            name: "git-http",
            image,
            imagePullPolicy: "IfNotPresent",
            command: ["/bin/sh", "-c", buildGitFixtureScript()],
            ports: [{ containerPort: 8080 }],
            env: [{ name: "HOME", value: "/tmp" }],
            securityContext: {
              readOnlyRootFilesystem: true,
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
            volumeMounts: [{ name: "tmp", mountPath: "/tmp" }],
          },
        ],
        volumes: [{ name: "tmp", emptyDir: { sizeLimit: "256Mi" } }],
      },
    },
    {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: "git-fixture", namespace },
      spec: {
        selector: { app: "git-fixture" },
        ports: [{ port: 8080, targetPort: 8080 }],
      },
    },
  ];

  for (const resource of manifests) {
    const res = await runKubectl(context, ["create", "-f", "-"], JSON.stringify(resource));
    if (res.exitCode !== 0) {
      throw new Error(`Failed creating git fixture ${resource.kind}: ${res.stderr}`);
    }
  }

  let commitSha: string | null = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const logs = await runKubectl(context, ["logs", "-n", namespace, "git-fixture"]);
    if (logs.exitCode === 0 && logs.stdout.includes("GIT_HTTP_READY")) {
      const match = /COMMIT_SHA=([a-f0-9]{40})/.exec(logs.stdout);
      if (match?.[1]) {
        commitSha = match[1];
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  if (!commitSha) {
    throw new Error(`In-cluster git fixture in ${namespace} did not become ready in time`);
  }

  return {
    namespace,
    commitSha,
    cloneOrigin: `http://git-fixture.${namespace}.svc.cluster.local:8080`,
    async dispose() {
      await runKubectl(context, [
        "delete",
        "namespace",
        namespace,
        "--wait=false",
        "--ignore-not-found=true",
      ]);
    },
  };
}

async function pollPromotionUntilSettled(
  controller: ReturnType<typeof createDeployTargetsController>,
  userID: string,
  projectID: string,
  promotionId: string,
  timeoutMs = 150_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const listed = await controller.list(userID, projectID);
    const promo = listed.promotions.find((item) => item.id === promotionId);
    if (!promo) throw new Error(`Promotion ${promotionId} disappeared`);
    if (promo.state !== "planning" && promo.state !== "applying") {
      return { promo, listed };
    }
    await new Promise((r) => setTimeout(r, 1_600));
  }
  throw new Error(`Promotion ${promotionId} did not settle within ${timeoutMs}ms`);
}

async function ownedDatabaseConnection() {
  const inherited = process.env["KABIRO_TEST_POSTGRES"];
  const server = inherited ? undefined : await ownedPostgresServer();
  const identity = inherited ? JSON.parse(inherited) : server?.identity;
  if (!identity) throw new Error("Owned PostgreSQL identity is missing");
  const target = await ownedTestDatabase(identity, crypto.randomUUID()).catch(async (cause) => {
    await server?.dispose();
    throw cause;
  });
  const prior = process.env["DATABASE_URL"];
  process.env["DATABASE_URL"] = target.url;
  const database = createDatabase();
  if (prior === undefined) delete process.env["DATABASE_URL"];
  else process.env["DATABASE_URL"] = prior;
  return {
    database,
    async dispose() {
      await database.client.end();
      await target.dispose();
      await server?.dispose();
    },
  };
}

test("real Kubernetes hardened Pulumi Pod executes plan -> approve -> apply with secret scrubbing and namespace cleanup", async () => {
  const context = process.env["KABIRO_DEPLOY_NATIVE_CONTEXT"]?.trim();
  if (!context) {
    throw new Error("Explicit KABIRO_DEPLOY_NATIVE_CONTEXT is required for native deploy proof");
  }

  const [gitFixture, dbFixture] = await Promise.all([
    startInClusterGitFixture(context, imagePins.deployRunner),
    ownedDatabaseConnection(),
  ]);

  const observedNamespaces = new Set<string>();
  const rawK8s = createKubectlKubernetesRequest(context);
  const k8sRequest: typeof rawK8s = async (method, path, body) => {
    if (method === "POST" && path === "/api/v1/namespaces" && body && typeof body === "object") {
      const name = (body as { metadata?: { name?: string } }).metadata?.name;
      if (name) observedNamespaces.add(name);
    }
    return rawK8s(method, path, body);
  };

  try {
    const { database } = dbFixture;
    const managerID = crypto.randomUUID();
    const projectID = crypto.randomUUID();
    const releaseID = crypto.randomUUID();
    const slug = `deploy-native-${projectID.slice(0, 8)}`;

    await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
        VALUES(${managerID},'Native Deploy Manager',${`${managerID}@deploy.test`},true)`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
        VALUES(${projectID},${slug},'Deploy Native Proof',${`${gitFixture.cloneOrigin}/repo.git`},'main','.kabiro/actor-template.json',${managerID},'the-harvesters')`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
        VALUES(${projectID},${managerID},'developer',true,${managerID})`;
    await database.client`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,state,notes,artifacts,created_by)
        VALUES(${releaseID},${projectID},${crypto.randomUUID()},'1.0.0',${gitFixture.commitSha},'published','Native K8s Pulumi release','[]'::jsonb,${managerID})`;

    const secretMap = new Map<string, StoredDeployTargetSecret>();
    const fakeForge = {
      getDefaultBranch: async () => ({ name: "main", headSha: gitFixture.commitSha }),
      getOptionalFile: async (_repo: unknown, filePath: string) =>
        filePath === "infra/Pulumi.yaml" ? "name: kabiro-native-proof\nruntime: nodejs\n" : null,
    } as unknown as ReturnType<typeof createForgejoClient>;

    const runner = createPulumiDeployRunner({
      runtimeSecret: "native-proof-runtime-secret-32-chars",
      env: { KABIRO_PULUMI_RUNNER_IMAGE: imagePins.deployRunner },
      k8sRequest,
    });
    expect(runner.configured).toBe(true);
    expect(runner.mode).toBe("kubernetes-pod");

    const controller = createDeployTargetsController({
      database,
      forge: fakeForge,
      forgeOwner: "kabiro",
      forgeTransportOrigin: gitFixture.cloneOrigin,
      runtimeSecret: "native-proof-runtime-secret-32-chars",
      runner,
      secrets: {
        configured: true,
        read: async (path) => secretMap.get(path),
        create: async (path, secret) => {
          secretMap.set(path, secret);
        },
      },
    });

    const target = await controller.save(managerID, projectID, {
      name: "Native Staging",
      provider: "kubernetes",
      environment: "staging",
      workingDir: "infra",
      authMode: "token",
      providerToken: "apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n",
      runtimeSecrets: [{ name: "API_SECRET", value: SECRET_PROBE_VALUE }],
      stackConfig: { releaseVersion: "1.0.0" },
    });

    // 1. Live Pulumi preview inside hardened zero-privilege K8s Pod
    const planned = await controller.plan(managerID, projectID, target.id, releaseID);
    expect(planned.state).toBe("planning");
    expect(planned.executionMode).toBe("kubernetes-pod");

    const { promo: planReady } = await pollPromotionUntilSettled(
      controller,
      managerID,
      projectID,
      planned.id,
    );
    expect(planReady.state).toBe("plan_ready");
    expect(planReady.planHash).toMatch(/^[a-f0-9]{64}$/);
    expect(planReady.plan?.refreshed).toBe(true);
    expect(planReady.plan?.summary.create).toBe(1);
    expect(planReady.plan?.resources.map((r) => r.name)).toContain("native-app");
    expect(planReady.logs ?? "").not.toContain(SECRET_PROBE_VALUE);
    expect(planReady.logs ?? "").toMatch(/SECRET_PROBE=\[(secret|redacted)\]/);

    // 2. Plan hash guard refuses a mismatched hash
    await expect(
      controller.approveAndApply(managerID, projectID, planReady.id, "0".repeat(64)),
    ).rejects.toThrow(/plan hash|changed/i);

    // 3. Live Pulumi up (--yes --refresh --json mixed JSON + NDJSON) inside hardened K8s Pod
    const { promotion: applying } = await controller.approveAndApply(
      managerID,
      projectID,
      planReady.id,
      planReady.planHash ?? "",
    );
    expect(applying.state).toBe("applying");

    const { promo: applied, listed } = await pollPromotionUntilSettled(
      controller,
      managerID,
      projectID,
      applying.id,
    );
    expect(applied.state).toBe("succeeded");
    expect(applied.plan?.summary.create).toBe(1);
    expect(applied.plan?.resources.map((r) => r.name)).toContain("native-app");
    expect(applied.liveUrls).toEqual(["https://native-proof.kabiro.example"]);
    expect(applied.logs ?? "").not.toContain(SECRET_PROBE_VALUE);
    expect(applied.logs ?? "").toMatch(/SECRET_PROBE=\[(secret|redacted)\]/);

    const updatedTarget = listed.targets.find((item) => item.id === target.id);
    expect(updatedTarget?.lastReleaseVersion).toBe("1.0.0");
    expect(updatedTarget?.liveUrls).toEqual(["https://native-proof.kabiro.example"]);

    // 4. Both ephemeral runner Namespaces were created and deleted cleanly
    expect(observedNamespaces.size).toBe(2);
    for (const ns of observedNamespaces) {
      const res = await runKubectl(context, ["get", "namespace", ns, "-o", "json"]);
      if (res.exitCode === 0) {
        const parsed = JSON.parse(res.stdout) as { status?: { phase?: string } };
        expect(parsed.status?.phase).toBe("Terminating");
      }
    }
  } finally {
    await Promise.allSettled([
      gitFixture.dispose(),
      dbFixture.dispose(),
      ...[...observedNamespaces].map((ns) =>
        runKubectl(context, ["delete", "namespace", ns, "--wait=false", "--ignore-not-found=true"]),
      ),
    ]);
  }
}, 240_000);
