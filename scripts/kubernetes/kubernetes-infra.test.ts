import { expect, test } from "bun:test";
import { withEnv } from "../../test/fixtures/integration-helpers";
import { runCommand, runProcess } from "./command";
import { kubernetesCommand } from "./config";
import { inClusterKubernetesBaseURL, serviceAccountConfiguration } from "./kubernetes-api";

const k8sEnv = (host: string, port: string, extra = {}) => ({
  KUBERNETES_SERVICE_HOST: host,
  KUBERNETES_SERVICE_PORT: port,
  ...extra,
});

test("inClusterKubernetesBaseURL, serviceAccountConfiguration, and kubernetesCommand", () => {
  expect(inClusterKubernetesBaseURL(k8sEnv("10.96.0.1", "443"))).toBe("https://10.96.0.1:443");
  expect(inClusterKubernetesBaseURL(k8sEnv("fd00::1", "6443"))).toBe("https://[fd00::1]:6443");
  expect(inClusterKubernetesBaseURL({})).toBeNull();
  expect(inClusterKubernetesBaseURL(k8sEnv("evil.example", "443"))).toBeNull();

  const cfg = serviceAccountConfiguration(
    k8sEnv("10.43.0.1", "443", { KABIRO_AUTH_SECRET: "nope" }),
  );
  expect(cfg["current-context"]).toBe("kabiro");
  expect(cfg.clusters[0]?.cluster).toEqual({
    server: "https://10.43.0.1:443",
    "certificate-authority": "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  });
  expect(cfg.users[0]?.user).toEqual({
    tokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token",
  });
  expect(JSON.stringify(cfg)).not.toMatch(/nope|insecure-skip-tls-verify/);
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

  expect(kubernetesCommand(["get", "nodes"], {})).toEqual(["kubectl", "get", "nodes"]);
  expect(kubernetesCommand(["port-forward"], { KABIRO_KUBERNETES_CONTEXT: "kabiro" })).toEqual([
    "kubectl",
    "--context",
    "kabiro",
    "port-forward",
  ]);
  expect(kubernetesCommand(["get"], { KABIRO_KUBERNETES_CONTEXT: "" })).toEqual(["kubectl", "get"]);
  expect(() => kubernetesCommand([], { KABIRO_KUBERNETES_CONTEXT: " unsafe " })).toThrow();
});

test("bounded infrastructure commands inherit env, drain streams, and enforce bounds", async () => {
  const key = "KABIRO_OWNED_COMMAND_ENVIRONMENT";
  const run = (code: string, stdin?: string, limits?: { timeoutMS: number; outputBytes: number }) =>
    runCommand([process.execPath, "-e", code], stdin, limits);
  await withEnv({ [key]: "owned" }, async () => {
    expect((await run(`process.stdout.write(process.env["${key}"] ?? "")`)).stdout).toBe("owned");
  });
  const io = await run(
    'process.stdout.write(await Bun.stdin.text()); process.stderr.write("err"); process.exit(7)',
    "in",
  );
  expect(io).toEqual({ stdout: "in", stderr: "err", exitCode: 7 });
  const exp = await runProcess(
    [
      process.execPath,
      "-e",
      `process.stdout.write(process.env["${key}"] + ":" + await Bun.stdin.text())`,
    ],
    { env: { [key]: "explicit" }, timeoutMS: 1000, outputBytes: 1024, input: "in" },
  );
  expect(exp).toEqual({ stdout: "explicit:in", stderr: "", exitCode: 0 });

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
