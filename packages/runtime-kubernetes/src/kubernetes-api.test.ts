import { expect, test } from "bun:test";
import { inClusterKubernetesBaseURL, runInClusterKubernetesREST } from "./kubernetes-api";

test("inClusterKubernetesBaseURL formats IPv4 and IPv6 service hosts safely", () => {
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
});

test("runInClusterKubernetesREST translates capacity kubectl reads and WorkerPool creates to REST", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const fakeRequest = async (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ) => {
    calls.push({ method, path, body });
    if (path.endsWith("/missing-pool")) return { status: 404, body: '{"reason":"NotFound"}' };
    return { status: 200, body: '{"items":[]}' };
  };

  expect(
    await runInClusterKubernetesREST(
      ["get", "workerpools", "--all-namespaces", "-l", "a=1,b=2", "-o", "json"],
      undefined,
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"items":[]}', stderr: "" });
  expect(
    await runInClusterKubernetesREST(
      [
        "get",
        "pods",
        "--all-namespaces",
        "--field-selector=status.phase!=Succeeded,status.phase!=Failed",
        "-o",
        "json",
      ],
      undefined,
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"items":[]}', stderr: "" });
  expect(
    await runInClusterKubernetesREST(
      ["get", "sandboxconfig", "nightly-1", "-o", "json"],
      undefined,
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"items":[]}', stderr: "" });
  expect(
    await runInClusterKubernetesREST(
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
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  expect(
    await runInClusterKubernetesREST(
      ["create", "-f", "-", "-o", "json"],
      JSON.stringify({
        apiVersion: "ate.dev/v1",
        kind: "WorkerPool",
        metadata: { name: "pool-1", namespace: "ate-system" },
      }),
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"items":[]}', stderr: "" });

  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
    "GET /apis/ate.dev/v1/workerpools?labelSelector=a%3D1%2Cb%3D2",
    "GET /api/v1/pods?fieldSelector=status.phase%21%3DSucceeded%2Cstatus.phase%21%3DFailed",
    "GET /apis/ate.dev/v1/sandboxconfigs/nightly-1",
    "GET /apis/ate.dev/v1/namespaces/ate-system/workerpools/missing-pool",
    "POST /apis/ate.dev/v1/namespaces/ate-system/workerpools",
  ]);
});

test("runInClusterKubernetesREST handles Developer IDE pod/namespace reads, creates, and raw deletes", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const fakeRequest = async (
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ) => {
    calls.push({ method, path, body });
    if (path.endsWith("/missing-ns")) return { status: 404, body: '{"reason":"NotFound"}' };
    return { status: 200, body: '{"metadata":{"uid":"u-1"}}' };
  };

  expect(
    await runInClusterKubernetesREST(
      ["get", "namespace", "missing-ns", "-o", "json"],
      undefined,
      fakeRequest,
    ),
  ).toEqual({ exitCode: 1, stdout: "", stderr: "NotFound" });
  expect(
    await runInClusterKubernetesREST(
      ["get", "pod", "editor-1", "-n", "ns-1", "-o", "json"],
      undefined,
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" });
  expect(
    await runInClusterKubernetesREST(
      ["create", "-f", "-", "-o", "json"],
      JSON.stringify({ kind: "Namespace", metadata: { name: "ns-1" } }),
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" });
  expect(
    await runInClusterKubernetesREST(
      ["create", "-f", "-", "-o", "json"],
      JSON.stringify({ kind: "Pod", metadata: { name: "editor-1", namespace: "ns-1" } }),
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" });
  expect(
    await runInClusterKubernetesREST(
      ["delete", "--raw", "/api/v1/namespaces/ns-1/pods/editor-1", "-f", "-"],
      '{"preconditions":{"uid":"u-1"}}',
      fakeRequest,
    ),
  ).toEqual({ exitCode: 0, stdout: '{"metadata":{"uid":"u-1"}}', stderr: "" });

  expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
    "GET /api/v1/namespaces/missing-ns",
    "GET /api/v1/namespaces/ns-1/pods/editor-1",
    "POST /api/v1/namespaces",
    "POST /api/v1/namespaces/ns-1/pods",
    "DELETE /api/v1/namespaces/ns-1/pods/editor-1",
  ]);
});
