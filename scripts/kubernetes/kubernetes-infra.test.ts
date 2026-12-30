import { expect, test } from "bun:test";
import { withEnv } from "../../test/fixtures/integration-helpers";
import { runCommand, runProcess } from "./command";
import { inClusterKubernetesBaseURL } from "./kubernetes-api";
import { mintForgeToken } from "./start";

const k8sEnv = (host: string, port: string, extra = {}) => ({
  KUBERNETES_SERVICE_HOST: host,
  KUBERNETES_SERVICE_PORT: port,
  ...extra,
});

test("inClusterKubernetesBaseURL validates in-cluster IP and port", () => {
  expect(inClusterKubernetesBaseURL(k8sEnv("10.96.0.1", "443"))).toBe("https://10.96.0.1:443");
  expect(inClusterKubernetesBaseURL(k8sEnv("fd00::1", "6443"))).toBe("https://[fd00::1]:6443");
  for (const env of [
    {},
    k8sEnv("evil.example", "443"),
    k8sEnv("10.43.0.1", "0"),
    k8sEnv("10.43.0.1", "70000"),
    k8sEnv("10.43.0.1", "443/other"),
  ])
    expect(inClusterKubernetesBaseURL(env)).toBeNull();
});

test.each([
  ["kabiro-local", true],
  ["a".repeat(63), true],
  ["a".repeat(64), false],
  ["", false],
  ["--all", false],
  ["kabiro local", false],
  ["Kabiro", false],
] as const)("local Kubernetes namespace and release validate %j", async (value, valid) => {
  for (const name of ["KABIRO_LOCAL_NAMESPACE", "KABIRO_LOCAL_DEPLOYMENT"]) {
    const result = await runProcess(
      [process.execPath, "-e", 'await import("./scripts/kabiro/local-kube.ts")'],
      {
        env: {
          ...process.env,
          KABIRO_LOCAL_NAMESPACE: "kabiro-local",
          KABIRO_LOCAL_DEPLOYMENT: "kabiro",
          [name]: value,
        },
      },
    );
    expect(result.exitCode === 0).toBe(valid);
    if (!valid) expect(result.stderr).toContain(`${name} must be a Kubernetes name`);
  }
});

test("mintForgeToken retries startup races, clears existing 400 tokens (with cleanup retry), and rejects non-retryable errors", async () => {
  const token = "a".repeat(40);
  const calls: Array<{ method: string; url: string; auth: string | null; body: string | null }> =
    [];
  let step = 0;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url,
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? init.body : null,
    });
    step++;
    if (step === 1) return new Response("not ready", { status: 401 });
    if (step === 2) return new Response("access token name has been used already", { status: 400 });
    if (step === 3) return new Response("transient", { status: 503 });
    if (step === 4) return new Response("access token name has been used already", { status: 400 });
    if (step === 5)
      return Response.json([
        { id: 7, name: "other-token" },
        { id: 9, name: "kabiro-kubernetes-v2" },
      ]);
    if (step === 6) return new Response(null, { status: 204 });
    return Response.json({ id: 10, sha1: token }, { status: 201 });
  }) as unknown as typeof fetch;

  const minted = await mintForgeToken(
    "http://forgejo.ns.svc:3000/api/v1/",
    "kabiro-mutation",
    "super-secret-pw",
    ["write:repository", "write:user", "write:package"],
    { fetchImpl: fakeFetch, retryDelayMS: 1, deadline: Date.now() + 5_000 },
  );
  expect(minted).toBe(token);
  const expectedAuth = `Basic ${Buffer.from("kabiro-mutation:super-secret-pw").toString("base64")}`;
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
    "POST http://forgejo.ns.svc:3000/api/v1/users/kabiro-mutation/tokens",
    "POST http://forgejo.ns.svc:3000/api/v1/users/kabiro-mutation/tokens",
    "GET http://forgejo.ns.svc:3000/api/v1/users/kabiro-mutation/tokens",
    "POST http://forgejo.ns.svc:3000/api/v1/users/kabiro-mutation/tokens",
    "GET http://forgejo.ns.svc:3000/api/v1/users/kabiro-mutation/tokens",
    "DELETE http://forgejo.ns.svc:3000/api/v1/users/kabiro-mutation/tokens/9",
    "POST http://forgejo.ns.svc:3000/api/v1/users/kabiro-mutation/tokens",
  ]);
  expect(calls[0]?.auth).toBe(expectedAuth);
  expect(calls[0]?.body).toBe(
    JSON.stringify({
      name: "kabiro-kubernetes-v2",
      scopes: ["write:repository", "write:user", "write:package"],
    }),
  );

  const forbiddenFetch = (async () =>
    new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
  await expect(
    mintForgeToken(
      "http://forgejo.ns.svc:3000/api/v1",
      "kabiro-identity-control",
      "top-secret",
      ["all"],
      { fetchImpl: forbiddenFetch, retryDelayMS: 1 },
    ),
  ).rejects.toThrow("Forgejo token mint for kabiro-identity-control failed (403)");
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
