import { describe, expect, test } from "bun:test";
import { runCommand, runEnvironmentCommand } from "./command";
import { kubernetesCommand, kubernetesConnectionEnvironment } from "./config";
import { inClusterKubernetesBaseURL, runInClusterKubernetesREST } from "./kubernetes-api";
import { serviceAccountConfiguration } from "./service-account";
import { runtimeVolumeClaimSpec } from "./storage";

describe("in-cluster Kubernetes REST, ServiceAccount, config and storage", () => {
  test("inClusterKubernetesBaseURL and serviceAccountConfiguration format IPv4/IPv6 safely and reject malformed hosts", () => {
    expect(
      inClusterKubernetesBaseURL({
        KUBERNETES_SERVICE_HOST: "10.96.0.1",
        KUBERNETES_SERVICE_PORT: "443",
      }),
    ).toBe("https://10.96.0.1:443");
    expect(
      inClusterKubernetesBaseURL({
        KUBERNETES_SERVICE_HOST: "fd00::1",
        KUBERNETES_SERVICE_PORT: "6443",
      }),
    ).toBe("https://[fd00::1]:6443");
    expect(inClusterKubernetesBaseURL({})).toBeNull();
    expect(
      inClusterKubernetesBaseURL({
        KUBERNETES_SERVICE_HOST: "evil.example",
        KUBERNETES_SERVICE_PORT: "443",
      }),
    ).toBeNull();

    const cfg = serviceAccountConfiguration({
      KUBERNETES_SERVICE_HOST: "10.43.0.1",
      KUBERNETES_SERVICE_PORT: "443",
      KABIRO_AUTH_SECRET: "must-not-be-copied",
    });
    expect(cfg.clusters[0]?.cluster).toEqual({
      server: "https://10.43.0.1:443",
      "certificate-authority": "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
    });
    expect(cfg.users[0]?.user).toEqual({
      tokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token",
    });
    expect(JSON.stringify(cfg)).not.toMatch(/must-not-be-copied|insecure-skip-tls-verify/);
    expect(cfg["current-context"]).toBe("kabiro");
    expect(
      serviceAccountConfiguration({
        KUBERNETES_SERVICE_HOST: "fd00::1",
        KUBERNETES_SERVICE_PORT: "6443",
      }).clusters[0]?.cluster.server,
    ).toBe("https://[fd00::1]:6443");
    for (const env of [
      {},
      { KUBERNETES_SERVICE_HOST: "attacker.example", KUBERNETES_SERVICE_PORT: "443" },
      { KUBERNETES_SERVICE_HOST: "10.43.0.1", KUBERNETES_SERVICE_PORT: "0" },
      { KUBERNETES_SERVICE_HOST: "10.43.0.1", KUBERNETES_SERVICE_PORT: "70000" },
      { KUBERNETES_SERVICE_HOST: "10.43.0.1", KUBERNETES_SERVICE_PORT: "443/other" },
    ])
      expect(() => serviceAccountConfiguration(env)).toThrow("in-cluster API");
  });

  test("runInClusterKubernetesREST translates kubectl reads, creates and raw deletes to REST", async () => {
    const calls: string[] = [];
    const fakeRequest = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string) => {
      calls.push(`${method} ${path}`);
      if (path.endsWith("/missing-pool") || path.endsWith("/missing-ns"))
        return { status: 404, body: '{"reason":"NotFound"}' };
      return {
        status: 200,
        body:
          path.includes("workerpool") || path.includes("sandbox") || path.includes("pods?")
            ? '{"items":[]}'
            : '{"metadata":{"uid":"u-1"}}',
      };
    };
    const cases: Array<
      [string[], string | undefined, { exitCode: number; stdout: string; stderr: string }, string]
    > = [
      [
        ["get", "workerpools", "--all-namespaces", "-l", "a=1,b=2", "-o", "json"],
        undefined,
        { exitCode: 0, stdout: '{"items":[]}', stderr: "" },
        "GET /apis/ate.dev/v1/workerpools?labelSelector=a%3D1%2Cb%3D2",
      ],
      [
        [
          "get",
          "pods",
          "--all-namespaces",
          "--field-selector=status.phase!=Succeeded,status.phase!=Failed",
          "-o",
          "json",
        ],
        undefined,
        { exitCode: 0, stdout: '{"items":[]}', stderr: "" },
        "GET /api/v1/pods?fieldSelector=status.phase%21%3DSucceeded%2Cstatus.phase%21%3DFailed",
      ],
      [
        ["get", "sandboxconfig", "nightly-1", "-o", "json"],
        undefined,
        { exitCode: 0, stdout: '{"items":[]}', stderr: "" },
        "GET /apis/ate.dev/v1/sandboxconfigs/nightly-1",
      ],
      [
        [
          "get",
          "workerpool",
          "missing-pool",
          "-n",
          "ate-system",
          "--ignore-not-found=true",
          "-o",
          "json",
        ],
        undefined,
        { exitCode: 0, stdout: "", stderr: "" },
        "GET /apis/ate.dev/v1/namespaces/ate-system/workerpools/missing-pool",
      ],
      [
        ["create", "-f", "-", "-o", "json"],
        JSON.stringify({
          apiVersion: "ate.dev/v1",
          kind: "WorkerPool",
          metadata: { name: "pool-1", namespace: "ate-system" },
        }),
        { exitCode: 0, stdout: '{"items":[]}', stderr: "" },
        "POST /apis/ate.dev/v1/namespaces/ate-system/workerpools",
      ],
      [
        ["get", "namespace", "missing-ns", "-o", "json"],
        undefined,
        { exitCode: 1, stdout: "", stderr: "NotFound" },
        "GET /api/v1/namespaces/missing-ns",
      ],
      [
        ["get", "pod", "editor-1", "-n", "ns-1", "-o", "json"],
        undefined,
        { exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" },
        "GET /api/v1/namespaces/ns-1/pods/editor-1",
      ],
      [
        ["create", "-f", "-", "-o", "json"],
        JSON.stringify({ kind: "Namespace", metadata: { name: "ns-1" } }),
        { exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" },
        "POST /api/v1/namespaces",
      ],
      [
        ["create", "-f", "-", "-o", "json"],
        JSON.stringify({ kind: "Pod", metadata: { name: "editor-1", namespace: "ns-1" } }),
        { exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" },
        "POST /api/v1/namespaces/ns-1/pods",
      ],
      [
        ["delete", "--raw", "/api/v1/namespaces/ns-1/pods/editor-1", "-f", "-"],
        '{"preconditions":{"uid":"u-1"}}',
        { exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" },
        "DELETE /api/v1/namespaces/ns-1/pods/editor-1",
      ],
    ];
    for (const [args, body, expected] of cases)
      expect(await runInClusterKubernetesREST(args, body, fakeRequest)).toEqual(expected);
    expect(calls).toEqual(cases.map((c) => c[3]));
  });

  test("kubernetesCommand, connection environment, and runtimeVolumeClaimSpec enforce strict bounds", () => {
    expect(kubernetesCommand(["get", "nodes"], {})).toEqual(["kubectl", "get", "nodes"]);
    expect(kubernetesCommand(["port-forward"], { KABIRO_KUBERNETES_CONTEXT: "kabiro" })).toEqual([
      "kubectl",
      "--context",
      "kabiro",
      "port-forward",
    ]);
    expect(kubernetesCommand(["get"], { KABIRO_KUBERNETES_CONTEXT: "" })).toEqual([
      "kubectl",
      "get",
    ]);
    expect(() => kubernetesCommand([], { KABIRO_KUBERNETES_CONTEXT: " unsafe " })).toThrow();

    const env = kubernetesConnectionEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/kabiro",
      KUBERNETES_SERVICE_HOST: "10.43.0.1",
      KUBERNETES_SERVICE_PORT: "443",
      KABIRO_AUTH_SECRET: "not-for-connection-workers",
      KABIRO_MODEL_API_KEY: "not-for-connection-workers",
    });
    expect(env.KUBERNETES_SERVICE_HOST).toBe("10.43.0.1");
    expect(env.KUBERNETES_SERVICE_PORT).toBe("443");
    expect(env.KUBECONFIG).toBeUndefined();
    expect(JSON.stringify(env)).not.toContain("not-for-connection-workers");

    expect(runtimeVolumeClaimSpec("8Gi", {})).toEqual({
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "8Gi" } },
    });
    expect(runtimeVolumeClaimSpec("8Gi", { KABIRO_STORAGE_CLASS: "managed-csi" })).toEqual({
      accessModes: ["ReadWriteOnce"],
      storageClassName: "managed-csi",
      resources: { requests: { storage: "8Gi" } },
    });
    for (const sc of ["-bad", "bad class", "bad/name", "bad..name", "x".repeat(64)])
      expect(() => runtimeVolumeClaimSpec("8Gi", { KABIRO_STORAGE_CLASS: sc })).toThrow();
  });
});

describe("bounded infrastructure commands", () => {
  test("inherits configured env, accepts explicit env/stdin, drains streams, and enforces timeout/output bounds", async () => {
    const key = "KABIRO_OWNED_COMMAND_ENVIRONMENT";
    const previous = process.env[key];
    process.env[key] = "current-owned-configuration";
    try {
      expect(
        (
          await runCommand([
            process.execPath,
            "-e",
            `process.stdout.write(process.env["${key}"] ?? "missing")`,
          ])
        ).stdout,
      ).toBe("current-owned-configuration");
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }

    expect(
      await runCommand(
        [
          process.execPath,
          "-e",
          'process.stdout.write(await Bun.stdin.text()); process.stderr.write("failed"); process.exit(7)',
        ],
        "owned input",
      ),
    ).toEqual({ stdout: "owned input", stderr: "failed", exitCode: 7 });

    expect(
      await runEnvironmentCommand(
        [
          process.execPath,
          "-e",
          `process.stdout.write(process.env["${key}"] + ":" + await Bun.stdin.text())`,
        ],
        { [key]: "explicit-owned-configuration" },
        { timeoutMS: 1000, outputBytes: 1024 },
        "owned input",
      ),
    ).toEqual({ stdout: "explicit-owned-configuration:owned input", stderr: "", exitCode: 0 });

    for (const [script, limits, err] of [
      [
        "setInterval(() => {}, 1000)",
        { timeoutMS: 50, outputBytes: 1024 },
        "timed out; outcome is unconfirmed",
      ],
      [
        'process.stdout.write("x".repeat(8192)); setInterval(() => {},1000)',
        { timeoutMS: 1000, outputBytes: 1024 },
        "output exceeded",
      ],
      [
        'process.stdout.write("x".repeat(768)); process.stderr.write("y".repeat(768)); setInterval(() => {},1000)',
        { timeoutMS: 1000, outputBytes: 1024 },
        "output exceeded",
      ],
    ] as const)
      await expect(runCommand([process.execPath, "-e", script], undefined, limits)).rejects.toThrow(
        err,
      );
  });
});
