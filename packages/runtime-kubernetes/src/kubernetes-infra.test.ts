import { describe, expect, test } from "bun:test";
import { runCommand, runEnvironmentCommand } from "./command";
import { kubernetesCommand, kubernetesConnectionEnvironment } from "./config";
import {
  inClusterKubernetesBaseURL,
  runtimeVolumeClaimSpec,
  serviceAccountConfiguration,
} from "./kubernetes-api";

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
