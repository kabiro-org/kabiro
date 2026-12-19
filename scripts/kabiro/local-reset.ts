import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBSTRATE_CONTROL_DEFAULTS } from "#runtime-kubernetes/substrate-control";
import {
  localBaseURL as baseURL,
  elapsedSeconds,
  kubectl,
  kubectlPsql,
  namespace,
  release,
  run as runLocal,
  runStreaming,
} from "./local-kube";

const startedAt = performance.now();
const workDir = await mkdtemp(join(tmpdir(), "kabiro-local-reset-"));
try {
  console.log(`[local-reset] Saving Helm values for ${namespace}/${release}…`);
  const values = (await runLocal(["helm", "-n", namespace, "get", "values", release, "-o", "yaml"]))
    .stdout;
  const valuesFile = join(workDir, "values.yaml");
  await writeFile(valuesFile, values);

  // Release any Substrate Actors (Workspaces, Verifications, Browsers) owned by this
  // installation before wiping Postgres, so old actors never remain pinned on worker pods
  // and exhaust compute capacity.
  console.log("[local-reset] Cleaning up owned Substrate Actors before uninstall…");
  const [actorRows, browserRows] = await Promise.all([
    kubectlPsql(
      "SELECT atespace || '|' || actor_name FROM kabiro.runtime_attempt WHERE state <> 'stopped';",
      { allowFailure: true },
    ),
    kubectlPsql(
      "SELECT atespace || '|' || actor_name FROM kabiro.browser_session WHERE actor_name IS NOT NULL AND cleaned_at IS NULL AND atespace IS NOT NULL;",
      { allowFailure: true },
    ),
  ]);
  const actorTargets = [
    ...new Set(
      [...actorRows.split("\n"), ...browserRows.split("\n")]
        .map((row) => row.trim())
        .filter((row) => row.includes("|")),
    ),
  ];
  const controlReq = (method: string, request: Record<string, unknown>) =>
    `${JSON.stringify({
      id: crypto.randomUUID(),
      endpoint: SUBSTRATE_CONTROL_DEFAULTS.endpoint,
      caFile: SUBSTRATE_CONTROL_DEFAULTS.caFile,
      tokenFile: SUBSTRATE_CONTROL_DEFAULTS.tokenFile,
      method,
      request,
    })}\n`;
  const controlArgs = [
    "exec",
    "-i",
    `deployment/${release}`,
    "-c",
    "kabiro",
    "--",
    SUBSTRATE_CONTROL_DEFAULTS.bridge,
  ];
  await Promise.allSettled(
    actorTargets.map(async (line) => {
      const [atespace, actorName] = line.split("|");
      if (!atespace || !actorName) return;
      const getResult = await kubectl(controlArgs, {
        allowFailure: true,
        captureStderr: true,
        stdin: controlReq("GetActor", { actor: { atespace, name: actorName } }),
      });
      if (!getResult.ok) return;
      try {
        const parsed = JSON.parse(getResult.stdout) as {
          result?: { metadata?: { uid?: string; version?: string | number } };
          metadata?: { uid?: string; version?: string | number };
        };
        const actor = parsed.result ?? parsed;
        const uid = actor.metadata?.uid;
        const version = actor.metadata?.version;
        if (!uid || !version) return;
        const delResult = await kubectl(controlArgs, {
          allowFailure: true,
          captureStderr: true,
          stdin: controlReq("DeleteActor", {
            actor: { atespace, name: actorName },
            options: { uid, version: String(version) },
          }),
        });
        if (!delResult.ok && delResult.stderr) {
          console.warn(`[local-reset] DeleteActor ${atespace}/${actorName}: ${delResult.stderr}`);
        }
      } catch {
        /* Actor already deleted or unreachable; continue reset. */
      }
    }),
  );

  console.log("[local-reset] Uninstalling release and clearing stateful application PVCs…");
  await kubectl(
    ["delete", "job", "-l", `app.kubernetes.io/instance=${release}`, "--ignore-not-found"],
    { allowFailure: true },
  );
  await runStreaming(["helm", "uninstall", release, "-n", namespace, "--wait"]);
  await kubectl(
    [
      "delete",
      "pvc",
      `data-${release}-postgres-0`,
      `data-${release}-forgejo-0`,
      `config-${release}-forgejo-0`,
      `data-${release}-openbao-0`,
      `${release}-objects`,
      `${release}-state`,
      "--ignore-not-found",
      "--wait=true",
      "--timeout=90s",
    ],
    { allowFailure: true },
  );
  await kubectl(["delete", "secret", `${release}-bootstrap-state`, "--ignore-not-found"], {
    allowFailure: true,
  });

  console.log(
    "[local-reset] Installing fresh Greenfield release (preserving voice cache & TLS/Substrate secrets)…",
  );
  await runStreaming([
    "helm",
    "install",
    release,
    "deploy/helm/kabiro",
    "-n",
    namespace,
    "-f",
    valuesFile,
    "--wait",
    "--timeout",
    "5m",
  ]);
  await runStreaming(["helm", "test", release, "-n", namespace]);
  console.log(
    `[local-reset] Fresh Greenfield install ready in ${elapsedSeconds(startedAt)} — ${baseURL}`,
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
