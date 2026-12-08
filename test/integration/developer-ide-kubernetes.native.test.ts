import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { developerIDEIdentity } from "#domain/workspace/developer-ide";
import { runEnvironmentCommand } from "#runtime-kubernetes/command";
import { kubernetesConnectionEnvironment } from "#runtime-kubernetes/config";
import { createDeveloperIDEClient } from "#runtime-kubernetes/developer-ide";
import { createDeveloperIDEKubernetesClient } from "#runtime-kubernetes/developer-ide-kubernetes";
import upstream from "../../upstream.json";
import { eventually } from "../fixtures/kabiro-process";

test("the editor-only Kubernetes path creates, observes and UID-deletes its exact nonprivileged Pod", async () => {
  const context = process.env["KABIRO_IDE_NATIVE_CONTEXT"];
  if (!context?.trim() || context !== context.trim())
    throw Error("Explicit KABIRO_IDE_NATIVE_CONTEXT is required");
  const owner = crypto.randomUUID();
  const identity = developerIDEIdentity(owner, 1, crypto.randomUUID());
  const directory = resolve(".kabiro/test-results/native-ide-kubernetes", owner);
  await mkdir(directory, { recursive: true });
  const writeEvidence = (name: string, payload: unknown) =>
    writeFile(resolve(directory, name), JSON.stringify(payload), { flag: "wx", mode: 0o600 });
  const input = {
    identity,
    image: upstream.node.image,
    namespaceUID: null as string | null,
    podUID: null as string | null,
  };
  await writeEvidence("intent.json", {
    owner,
    context,
    ...input,
    nativeSubstrateProof: false,
    editorApplicationProof: false,
  });
  const calls: string[][] = [];
  let namespaceUID: string | undefined;
  let podUID: string | undefined;
  const execute = async (args: string[], body?: string) => {
    calls.push(args);
    const result = await runEnvironmentCommand(
      ["kubectl", "--context", context, "--request-timeout=10s", ...args],
      kubernetesConnectionEnvironment(),
      { timeoutMS: 15_000, outputBytes: 4 * 1024 * 1024 },
      body,
    );
    if (args[0] === "create" && result.exitCode === 0) {
      const declaration = JSON.parse(body ?? "null");
      const { uid } = z
        .object({ metadata: z.object({ uid: z.string().min(1) }) })
        .parse(JSON.parse(result.stdout)).metadata;
      if (declaration.kind === "Namespace") namespaceUID = uid;
      if (declaration.kind === "Pod") podUID = uid;
    }
    return result;
  };
  const kubernetes = createDeveloperIDEKubernetesClient(execute);
  const client = createDeveloperIDEClient(kubernetes, async (args, body) => {
    const result = await execute(args, body === undefined ? undefined : JSON.stringify(body));
    if (result.exitCode === 0) return result.stdout;
    if (/NotFound|not found/.test(result.stderr)) return null;
    throw Error(`Owned editor infrastructure observation failed: ${result.stderr.slice(-1000)}`);
  });
  let failed = false;
  let failure: unknown;
  try {
    expect(await kubernetes.getNamespace(identity.namespace)).toBeNull();
    const admitted = await client.prepare(input);
    input.namespaceUID = admitted.namespaceUID;
    input.podUID = admitted.podUID;
    if (!namespaceUID || !podUID)
      throw Error("Original editor Create identities were not recorded");
    expect([input.namespaceUID, input.podUID]).toEqual([namespaceUID, podUID]);
    await eventually(
      () => client.observe(input),
      (v) => v?.failed === true,
      "Owned Node component did not finish in its nonprivileged editor declaration",
      60_000,
    );
    const readPod = async () => {
      const res = await execute([
        "get",
        "pod",
        identity.podName,
        "-n",
        identity.namespace,
        "-o",
        "json",
      ]);
      if (res.exitCode !== 0) throw Error("Owned editor Pod was not independently observed");
      return JSON.parse(res.stdout);
    };
    const pod = await readPod();
    expect(pod.status.phase).toBe("Succeeded");
    expect(pod.metadata.uid).toBe(podUID);
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.containers[0].securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ["ALL"] },
    });
    expect(JSON.stringify(pod.spec.volumes)).not.toMatch(/hostPath|docker\.sock/);
    await expect(client.stop({ ...input, podUID: crypto.randomUUID() })).rejects.toThrow(
      "persisted intent",
    );
    expect((await readPod()).metadata.uid).toBe(podUID);
    await client.stop(input);
    expect(await client.observe(input)).toBeNull();
    await client.stop(input);
    expect(calls.filter((a) => a[0] === "create")).toHaveLength(2);
    expect(calls.filter((a) => a[0] === "delete")).toHaveLength(1);
    expect(
      calls.some((a) => a.includes("apply") || a.includes("patch") || a.includes("finalize")),
    ).toBe(false);
    await writeEvidence("observations.json", {
      lifecycleAssertionsPassed: true,
      namespaceUID,
      podUID,
      node: pod.spec.nodeName,
      image: input.image,
      calls,
      nativeSubstrateProof: false,
      editorApplicationProof: false,
    });
  } catch (cause) {
    failed = true;
    failure = cause;
  }
  try {
    client.close();
    const current = await kubernetes.getNamespace(identity.namespace);
    if (current) {
      if (
        !namespaceUID ||
        current.uid !== namespaceUID ||
        current.labels["kabiro.dev/runtime-owner"] !== owner ||
        current.labels["app.kubernetes.io/managed-by"] !== "kabiro"
      )
        throw Error("Owned editor Namespace identity changed; resources retained");
      if (podUID) await client.stop({ ...input, namespaceUID, podUID });
      const remaining = await execute([
        "get",
        "pods,pvc,secrets,services",
        "-n",
        identity.namespace,
        "-o",
        "json",
      ]);
      if (
        remaining.exitCode !== 0 ||
        z.object({ items: z.array(z.unknown()) }).parse(JSON.parse(remaining.stdout)).items.length
      )
        throw Error("Unexpected editor fixture resources remain; Namespace retained");
      const deletion = {
        apiVersion: "v1",
        kind: "DeleteOptions",
        preconditions: { uid: namespaceUID },
      };
      await writeEvidence("cleanup-intent.json", {
        context,
        namespace: identity.namespace,
        deletion,
      });
      const deleted = await execute(
        ["delete", "--raw", `/api/v1/namespaces/${identity.namespace}`, "-f", "-"],
        JSON.stringify(deletion),
      );
      if (deleted.exitCode !== 0) throw Error("Owned editor Namespace deletion is unconfirmed");
      await eventually(
        () => kubernetes.getNamespace(identity.namespace),
        (v) => v === null,
        "Owned editor Namespace remained",
        60_000,
      );
    }
    await writeEvidence("cleanup.json", { removed: true, namespaceUID, podUID });
  } catch (cause) {
    if (failed) throw new AggregateError([failure, cause], "Editor proof and owned cleanup failed");
    throw cause;
  }
  if (failed) throw failure;
  await writeEvidence("result.json", {
    passed: true,
    namespaceUID,
    podUID,
    observations: "observations.json",
    cleanup: "cleanup.json",
    nativeSubstrateProof: false,
    editorApplicationProof: false,
  });
}, 180_000);
