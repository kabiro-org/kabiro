import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBSTRATE_CONTROL_DEFAULTS as CTRL } from "../../apps/kabiro/src/coding/runtime/substrate-control";
import {
  localBaseURL as baseURL,
  elapsedSeconds,
  helm,
  kubectl,
  kubectlPsql,
  namespace,
  release,
  sh,
} from "./local-kube";

const soft = { allowFailure: true } as const;
const startedAt = performance.now();
const workDir = await mkdtemp(join(tmpdir(), "kabiro-local-reset-"));
try {
  console.log(`[local-reset] Saving Helm values for ${namespace}/${release}…`);
  const valuesFile = join(workDir, "values.yaml");
  await writeFile(valuesFile, (await helm(sh(`get values ${release} -o yaml`))).stdout);

  console.log("[local-reset] Cleaning up owned Substrate Actors before uninstall…");
  const q = await kubectlPsql(
    "SELECT atespace || '|' || actor_name FROM kabiro.workspace WHERE actor_uid IS NOT NULL;",
    soft,
  );
  const actors = q.ok
    ? q.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s.includes("|"))
    : [];
  const ctrlArgs = [...sh(`exec -i deployment/${release} -c kabiro --`), CTRL.bridge];
  const ctrl = (method: string, request: Record<string, unknown>) =>
    kubectl(ctrlArgs, {
      ...soft,
      captureStderr: true,
      stdin: `${JSON.stringify({ id: crypto.randomUUID(), endpoint: CTRL.endpoint, caFile: CTRL.caFile, tokenFile: CTRL.tokenFile, method, request })}\n`,
    });
  await Promise.allSettled(
    actors.map(async (line) => {
      const [atespace, name] = line.split("|");
      if (!atespace || !name) return;
      const got = await ctrl("GetActor", { actor: { atespace, name } });
      if (!got.ok) return;
      try {
        const p = JSON.parse(got.stdout) as {
          result?: { metadata?: { uid?: string; version?: string | number } };
          metadata?: { uid?: string; version?: string | number };
        };
        const { uid, version } = (p.result ?? p).metadata ?? {};
        if (!uid || !version) return;
        const del = await ctrl("DeleteActor", {
          actor: { atespace, name },
          options: { uid, version: String(version) },
        });
        if (!del.ok && del.stderr)
          console.warn(`[local-reset] DeleteActor ${atespace}/${name}: ${del.stderr}`);
      } catch {
        /* Actor already deleted or unreachable; continue reset. */
      }
    }),
  );

  console.log("[local-reset] Uninstalling release and clearing stateful PVCs…");
  await kubectl(sh(`delete job -l app.kubernetes.io/instance=${release} --ignore-not-found`), soft);
  await helm(sh(`uninstall ${release} --wait`), { stream: true });
  await kubectl(
    sh(
      `delete pvc data-${release}-postgres-0 data-${release}-forgejo-0 config-${release}-forgejo-0 data-${release}-openbao-0 ${release}-objects --ignore-not-found --wait=true --timeout=90s`,
    ),
    soft,
  );
  await kubectl(sh(`delete secret ${release}-bootstrap-state --ignore-not-found`), soft);

  const overrideImage = process.env["KABIRO_LOCAL_IMAGE"]?.trim();
  console.log("[local-reset] Installing fresh Greenfield release…");
  await helm(
    [
      ...sh(`install ${release} deploy/helm/kabiro -f`),
      valuesFile,
      ...(overrideImage ? ["--set", `image=${overrideImage}`] : []),
      ...sh("--wait --timeout 5m"),
    ],
    {
      stream: true,
    },
  );
  await helm(["test", release], { stream: true });
  console.log(`[local-reset] Ready in ${elapsedSeconds(startedAt)} — ${baseURL}`);
} finally {
  await rm(workDir, { recursive: true, force: true });
}
