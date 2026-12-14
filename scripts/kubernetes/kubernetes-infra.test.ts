import { expect, test } from "bun:test";
import { withEnv } from "../../test/fixtures/integration-helpers";
import { runCommand, runEnvironmentCommand } from "./command";
import { kubernetesCommand, kubernetesConnectionEnvironment } from "./config";
import { inClusterKubernetesBaseURL, serviceAccountConfiguration } from "./kubernetes-api";

const k8sEnv = (host: string, port: string, extra = {}) => ({
  KUBERNETES_SERVICE_HOST: host,
  KUBERNETES_SERVICE_PORT: port,
  ...extra,
});

test("inClusterKubernetesBaseURL, serviceAccountConfiguration, kubernetesCommand, and connection env", () => {
  expect([
    inClusterKubernetesBaseURL(k8sEnv("10.96.0.1", "443")),
    inClusterKubernetesBaseURL(k8sEnv("fd00::1", "6443")),
    inClusterKubernetesBaseURL({}),
    inClusterKubernetesBaseURL(k8sEnv("evil.example", "443")),
  ]).toEqual(["https://10.96.0.1:443", "https://[fd00::1]:6443", null, null]);

  const cfg = serviceAccountConfiguration(
    k8sEnv("10.43.0.1", "443", { KABIRO_AUTH_SECRET: "must-not-be-copied" }),
  );
  expect(cfg["current-context"]).toBe("kabiro");
  expect(cfg.clusters[0]?.cluster).toEqual({
    server: "https://10.43.0.1:443",
    "certificate-authority": "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  });
  expect(cfg.users[0]?.user).toEqual({
    tokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token",
  });
  expect(JSON.stringify(cfg)).not.toMatch(/must-not-be-copied|insecure-skip-tls-verify/);
  expect(serviceAccountConfiguration(k8sEnv("fd00::1", "6443")).clusters[0]?.cluster.server).toBe(
    "https://[fd00::1]:6443",
  );
  for (const env of [
    {},
    k8sEnv("attacker.example", "443"),
    k8sEnv("10.43.0.1", "0"),
    k8sEnv("10.43.0.1", "70000"),
    k8sEnv("10.43.0.1", "443/other"),
  ])
    expect(() => serviceAccountConfiguration(env)).toThrow("in-cluster API");

  expect([
    kubernetesCommand(["get", "nodes"], {}),
    kubernetesCommand(["port-forward"], { KABIRO_KUBERNETES_CONTEXT: "kabiro" }),
    kubernetesCommand(["get"], { KABIRO_KUBERNETES_CONTEXT: "" }),
  ]).toEqual([
    ["kubectl", "get", "nodes"],
    ["kubectl", "--context", "kabiro", "port-forward"],
    ["kubectl", "get"],
  ]);
  expect(() => kubernetesCommand([], { KABIRO_KUBERNETES_CONTEXT: " unsafe " })).toThrow();

  const env = kubernetesConnectionEnvironment(
    k8sEnv("10.43.0.1", "443", {
      PATH: "/usr/bin",
      HOME: "/home/kabiro",
      KABIRO_AUTH_SECRET: "not-for-connection-workers",
      KABIRO_MODEL_API_KEY: "not-for-connection-workers",
    }),
  );
  expect([env.KUBERNETES_SERVICE_HOST, env.KUBERNETES_SERVICE_PORT, env.KUBECONFIG]).toEqual([
    "10.43.0.1",
    "443",
    undefined,
  ]);
  expect(JSON.stringify(env)).not.toContain("not-for-connection-workers");
});

test("bounded infrastructure commands inherit env, drain streams, and enforce timeout/output bounds", async () => {
  const key = "KABIRO_OWNED_COMMAND_ENVIRONMENT";
  const run = (code: string, stdin?: string, limits?: { timeoutMS: number; outputBytes: number }) =>
    runCommand([process.execPath, "-e", code], stdin, limits);
  await withEnv({ [key]: "current-owned-configuration" }, async () => {
    expect((await run(`process.stdout.write(process.env["${key}"] ?? "missing")`)).stdout).toBe(
      "current-owned-configuration",
    );
  });
  expect(
    await run(
      'process.stdout.write(await Bun.stdin.text()); process.stderr.write("failed"); process.exit(7)',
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

  for (const [code, timeoutMS, err] of [
    ["setInterval(() => {}, 1000)", 50, "timed out; outcome is unconfirmed"],
    ['process.stdout.write("x".repeat(8192)); setInterval(() => {},1000)', 1000, "output exceeded"],
    [
      'process.stdout.write("x".repeat(768)); process.stderr.write("y".repeat(768)); setInterval(() => {},1000)',
      1000,
      "output exceeded",
    ],
  ] as const)
    await expect(run(code, undefined, { timeoutMS, outputBytes: 1024 })).rejects.toThrow(err);
});
