import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SUBSTRATE_CONTROL_DEFAULTS as CTRL,
  createSubstrateControl,
  SubstrateRPCError,
} from "../../apps/kabiro/src/coding/runtime/substrate-control";
import { runBounded } from "../../apps/kabiro/src/shared/run-bounded";
import {
  localBaseURL as baseURL,
  elapsedSeconds,
  helm,
  kubectl,
  kubectlBun,
  kubectlPsql,
  namespace,
  release,
} from "./local-kube";

const soft = { allowFailure: true } as const;
const startedAt = performance.now();
const workDir = await mkdtemp(join(tmpdir(), "kabiro-local-reset-"));
try {
  console.log(`[local-reset] Saving Helm values for ${namespace}/${release}…`);
  const valuesFile = join(workDir, "values.yaml");
  await writeFile(valuesFile, (await helm(["get", "values", release, "-o", "yaml"])).stdout);

  console.log("[local-reset] Cleaning up owned Substrate Actors before uninstall…");
  const q = await kubectlPsql(
    "SELECT atespace || '|' || actor_name || '|' || actor_uid FROM kabiro.workspace WHERE actor_uid IS NOT NULL;",
  );
  const actors = q.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.includes("|"));
  const ctrl = createSubstrateControl(async (method, request, options) => {
    // The socket and bridge live in the Kabiro container, where its mTLS
    // credentials are mounted. stdin remains open for the bridge lifetime;
    // requests go to HTTP /rpc, never to its stdin.
    const payload = JSON.stringify({
      endpoint: CTRL.endpoint,
      caFile: CTRL.caFile,
      tokenFile: CTRL.tokenFile,
      timeoutMs: options?.timeoutMs ?? 180_000,
      method,
      request,
    });
    const code = `
      const fs = await import("node:fs/promises");
      const dir = await fs.mkdtemp("/tmp/kabiro-reset-");
      await fs.chmod(dir, 0o700);
      const sock = dir + "/bridge.sock";
      const child = Bun.spawn([${JSON.stringify(CTRL.bridge)}, sock], {
        stdin: "pipe", stdout: "pipe", stderr: "inherit"
      });
      const startupTimeout = setTimeout(() => child.kill(), 10000);
      try {
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let ready = "";
        while (!ready.includes("\\n")) {
          const { done, value } = await reader.read();
          if (done) throw new Error("Substrate control bridge exited before readiness");
          ready += decoder.decode(value, { stream: true });
        }
        clearTimeout(startupTimeout);
        await reader.cancel();
        const response = await fetch("http://localhost/rpc", {
          unix: sock, method: "POST", headers: { "content-type": "application/json" },
          body: ${JSON.stringify(payload)}, signal: AbortSignal.timeout(185000)
        });
        if (!response.ok) throw new Error("Substrate control HTTP " + response.status);
        console.log(await response.text());
      } finally {
        clearTimeout(startupTimeout);
        child.stdin.end();
        child.kill();
        await child.exited;
        await fs.rm(dir, { recursive: true, force: true });
      }
    `;
    const response = await kubectlBun(code, { captureStderr: true });
    const frame = JSON.parse(response.stdout) as {
      result?: unknown;
      error?: { code: string; message: string };
    };
    if (frame.error) throw new SubstrateRPCError(frame.error.code, frame.error.message);
    return frame.result;
  });
  const cleanupErrors: string[] = [];
  await runBounded(actors, 4, async (line) => {
    const [atespace, name, uid] = line.split("|");
    try {
      if (!atespace || !name || !uid) throw new Error("Invalid owned Actor reference");
      if (!(await ctrl.deleteActor({ atespace, name }, { uid, throwOnError: true })))
        throw new Error("Substrate returned no usable Actor metadata for cleanup");
    } catch (cause) {
      const message = `${atespace}/${name}: ${cause instanceof Error ? cause.message : String(cause)}`;
      console.error(`[local-reset] Substrate cleanup failed: ${message}`);
      cleanupErrors.push(message);
    }
  });
  if (cleanupErrors.length)
    throw new Error(
      `Substrate cleanup failed for ${cleanupErrors.length} Actor(s). Release was not uninstalled.`,
    );

  console.log("[local-reset] Uninstalling release and clearing stateful PVCs…");
  await kubectl(
    ["delete", "job", "-l", `app.kubernetes.io/instance=${release}`, "--ignore-not-found"],
    soft,
  );
  await helm(["uninstall", release, "--wait"], { stream: true });
  await kubectl(
    [
      "delete",
      "pvc",
      `data-${release}-postgres-0`,
      `data-${release}-forgejo-0`,
      `config-${release}-forgejo-0`,
      `data-${release}-openbao-0`,
      `${release}-objects`,
      "--ignore-not-found",
      "--wait=true",
      "--timeout=90s",
    ],
    soft,
  );
  await kubectl(["delete", "secret", `${release}-bootstrap-state`, "--ignore-not-found"], soft);

  const overrideImage = process.env["KABIRO_LOCAL_IMAGE"]?.trim();
  console.log("[local-reset] Installing fresh Greenfield release…");
  await helm(
    [
      "install",
      release,
      "deploy/helm/kabiro",
      "-f",
      valuesFile,
      ...(overrideImage ? ["--set", `image=${overrideImage}`] : []),
      "--wait",
      "--timeout",
      "5m",
    ],
    {
      stream: true,
    },
  );
  console.log(`[local-reset] Ready in ${elapsedSeconds(startedAt)} — ${baseURL}`);
} finally {
  await rm(workDir, { recursive: true, force: true });
}
