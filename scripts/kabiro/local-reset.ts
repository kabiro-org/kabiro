import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBSTRATE_CONTROL_DEFAULTS as CTRL } from "../../apps/kabiro/src/coding/runtime/substrate-control";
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
    .filter((s) => s.includes("|"))
    .map((line) => {
      const [atespace, name, uid] = line.split("|");
      return { atespace: atespace ?? "", name: name ?? "", uid: uid ?? "" };
    });
  if (actors.length) {
    // Reuse ONE persistent substrate-control bridge inside the Kabiro pod for all Actors.
    const code = `
      const fs = await import("node:fs/promises");
      const dir = await fs.mkdtemp("/tmp/kabiro-reset-");
      await fs.chmod(dir, 0o700);
      const sock = dir + "/bridge.sock";
      const child = Bun.spawn([${JSON.stringify(CTRL.bridge)}, sock], {
        stdin: "pipe", stdout: "pipe", stderr: "inherit"
      });
      const startupTimeout = setTimeout(() => child.kill(), 10000);
      const rpc = async (method, request) => {
        const res = await fetch("http://localhost/rpc", {
          unix: sock, method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            endpoint: ${JSON.stringify(CTRL.endpoint)},
            caFile: ${JSON.stringify(CTRL.caFile)},
            tokenFile: ${JSON.stringify(CTRL.tokenFile)},
            timeoutMs: 180000, method, request
          }),
          signal: AbortSignal.timeout(185000)
        });
        if (!res.ok) throw new Error("Substrate control HTTP " + res.status);
        const frame = await res.json();
        if (frame.error) throw Object.assign(new Error(frame.error.message), { code: frame.error.code });
        return frame.result;
      };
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
        const targets = ${JSON.stringify(actors)};
        const failures = [];
        for (const t of targets) {
          try {
            if (!t.atespace || !t.name || !t.uid) throw new Error("Invalid owned Actor reference");
            const ref = { actor: { atespace: t.atespace, name: t.name } };
            let current;
            try { current = await rpc("GetActor", ref); }
            catch (e) { if (e && e.code === "NotFound") continue; throw e; }
            const meta = current?.actor?.metadata ?? current?.metadata;
            if (typeof meta?.uid !== "string" || typeof meta?.version !== "string")
              throw new Error("Substrate returned no usable Actor metadata for cleanup");
            if (meta.uid !== t.uid) continue;
            try { await rpc("DeleteActor", { ...ref, options: { uid: meta.uid, version: meta.version } }); }
            catch (e) { if (!e || e.code !== "NotFound") throw e; }
          } catch (cause) {
            failures.push(t.atespace + "/" + t.name + ": " + (cause instanceof Error ? cause.message : String(cause)));
          }
        }
        console.log(JSON.stringify({ failures }));
      } finally {
        clearTimeout(startupTimeout);
        child.stdin.end();
        child.kill();
        await child.exited;
        await fs.rm(dir, { recursive: true, force: true });
      }
    `;
    const response = await kubectlBun(code, { captureStderr: true });
    const { failures } = JSON.parse(response.stdout) as { failures: string[] };
    for (const message of failures)
      console.error(`[local-reset] Substrate cleanup failed: ${message}`);
    if (failures.length)
      throw new Error(
        `Substrate cleanup failed for ${failures.length} Actor(s). Release was not uninstalled.`,
      );
  }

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
