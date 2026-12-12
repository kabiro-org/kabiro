import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const kubeconfig = process.env["KUBECONFIG"] ?? resolve(".kabiro/local-cluster.kubeconfig");
const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
const release = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "kabiro";
const baseURL = process.env["KABIRO_LOCAL_URL"] ?? "https://kabiro.local";
const kenv = { ...process.env, KUBECONFIG: kubeconfig };

async function run(command: string[], allowFailure = false) {
  const proc = Bun.spawn(command, {
    env: kenv,
    stdin: "inherit",
    stdout: "pipe",
    stderr: "inherit",
  });
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  if (code !== 0 && !allowFailure) {
    throw new Error(`Command failed (${code}): ${command.join(" ")}`);
  }
  return stdout.trim();
}

async function runStreaming(command: string[]) {
  const proc = Bun.spawn(command, {
    env: kenv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${command.join(" ")}`);
  }
}

const startedAt = Date.now();
const workDir = await mkdtemp(join(tmpdir(), "kabiro-local-reset-"));
try {
  console.log(`[local-reset] Saving Helm values for ${namespace}/${release}…`);
  const values = await run(["helm", "-n", namespace, "get", "values", release, "-o", "yaml"]);
  const valuesFile = join(workDir, "values.yaml");
  await writeFile(valuesFile, values);

  // Release any Substrate Actors (Workspaces, Verifications, Browsers) and Developer IDE
  // namespaces owned by this installation before wiping Postgres, so old actors never
  // remain pinned on worker pods and exhaust compute capacity.
  console.log(
    "[local-reset] Cleaning up owned Substrate Actors & IDE namespaces before uninstall…",
  );
  const [actorRows, browserRows, editorRows] = await Promise.all([
    run(
      [
        "kubectl",
        "-n",
        namespace,
        "exec",
        `${release}-postgres-0`,
        "--",
        "psql",
        "-U",
        "kabiro",
        "-d",
        "kabiro",
        "-tAc",
        "SELECT atespace || '|' || (meta->>'actorName') FROM kabiro.runtime_attempt WHERE atespace IS NOT NULL AND (meta->>'actorName') IS NOT NULL AND deleted_at IS NULL;",
      ],
      true,
    ),
    run(
      [
        "kubectl",
        "-n",
        namespace,
        "exec",
        `${release}-postgres-0`,
        "--",
        "psql",
        "-U",
        "kabiro",
        "-d",
        "kabiro",
        "-tAc",
        "SELECT (session->>'atespace') || '|' || (session->>'actorName') FROM kabiro.runtime_attempt, jsonb_array_elements(COALESCE(browser_sessions, '[]'::jsonb)) AS session WHERE session->>'state' NOT IN ('closed', 'failed') AND session->>'atespace' IS NOT NULL AND session->>'actorName' IS NOT NULL;",
      ],
      true,
    ),
    run(
      [
        "kubectl",
        "-n",
        namespace,
        "exec",
        `${release}-postgres-0`,
        "--",
        "psql",
        "-U",
        "kabiro",
        "-d",
        "kabiro",
        "-tAc",
        "SELECT DISTINCT 'kabiro-editor-' || replace(developer_ide->>'resourceId', '-', '') FROM kabiro.account_access WHERE developer_ide->>'resourceId' IS NOT NULL;",
      ],
      true,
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
      endpoint: "api.ate-system.svc:443",
      serverName: "api.ate-system.svc",
      caFile: "/run/kabiro/substrate-control/ca.pem",
      tokenFile: "/run/kabiro/substrate-control/token",
      method,
      request,
    })}\n`;
  await Promise.allSettled(
    actorTargets.map(async (line) => {
      const [atespace, actorName] = line.split("|");
      if (!atespace || !actorName) return;
      const getProc = Bun.spawn(
        [
          "kubectl",
          "-n",
          namespace,
          "exec",
          "-i",
          `deployment/${release}`,
          "-c",
          "kabiro",
          "--",
          "/usr/local/bin/kabiro-substrate-control",
        ],
        {
          env: kenv,
          stdin: new TextEncoder().encode(
            controlReq("GetActor", { actor: { atespace, name: actorName } }),
          ),
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      const metaText = await new Response(getProc.stdout).text();
      if ((await getProc.exited) !== 0) return;
      try {
        const parsed = JSON.parse(metaText) as {
          metadata?: { uid?: string; version?: string | number };
        };
        const uid = parsed.metadata?.uid;
        const version = parsed.metadata?.version;
        if (!uid || !version) return;
        const delProc = Bun.spawn(
          [
            "kubectl",
            "-n",
            namespace,
            "exec",
            "-i",
            `deployment/${release}`,
            "-c",
            "kabiro",
            "--",
            "/usr/local/bin/kabiro-substrate-control",
          ],
          {
            env: kenv,
            stdin: new TextEncoder().encode(
              controlReq("DeleteActor", {
                actor: { atespace, name: actorName },
                options: { uid, version: String(version) },
              }),
            ),
            stdout: "ignore",
            stderr: "pipe",
          },
        );
        const stderr = await new Response(delProc.stderr).text();
        if ((await delProc.exited) !== 0 && stderr.trim()) {
          console.warn(`[local-reset] DeleteActor ${atespace}/${actorName}: ${stderr.trim()}`);
        }
      } catch {
        /* Actor already deleted or unreachable; continue reset. */
      }
    }),
  );
  const editorNamespaces = editorRows
    .split("\n")
    .map((ns) => ns.trim())
    .filter((ns) => ns.startsWith("kabiro-editor-"));
  if (editorNamespaces.length) {
    await run(
      ["kubectl", "delete", "namespace", ...editorNamespaces, "--ignore-not-found", "--wait=false"],
      true,
    );
  }

  console.log("[local-reset] Uninstalling release and clearing stateful application PVCs…");
  await run(
    [
      "kubectl",
      "-n",
      namespace,
      "delete",
      "job",
      "-l",
      `app.kubernetes.io/instance=${release}`,
      "--ignore-not-found",
    ],
    true,
  );
  await runStreaming(["helm", "uninstall", release, "-n", namespace, "--wait"]);
  await run(
    [
      "kubectl",
      "-n",
      namespace,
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
    true,
  );
  await run(
    [
      "kubectl",
      "-n",
      namespace,
      "delete",
      "secret",
      `${release}-backup-openbao`,
      "--ignore-not-found",
    ],
    true,
  );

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
    `[local-reset] Fresh Greenfield install ready in ${((Date.now() - startedAt) / 1000).toFixed(1)}s — ${baseURL}`,
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
