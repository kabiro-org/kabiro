import { resolve } from "node:path";

const kubeconfig = process.env["KUBECONFIG"] ?? resolve(".kabiro/local-cluster.kubeconfig");
const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
const release = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "factory";
const baseURL = process.env["KABIRO_LOCAL_URL"] ?? "https://kabiro.local";
const kenv = { ...process.env, KUBECONFIG: kubeconfig };

async function run(command: string[]) {
  const proc = Bun.spawn(command, { env: kenv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

const [helmList, pods, readyResp, dbStatus, metricsResp] = await Promise.all([
  run(["helm", "-n", namespace, "list", "-f", `^${release}$`]),
  run(["kubectl", "-n", namespace, "get", "pods", "-o", "wide"]),
  run([
    "kubectl",
    "-n",
    namespace,
    "exec",
    `deployment/${release}`,
    "--",
    "bun",
    "-e",
    'const r = await fetch("http://127.0.0.1:3000/health/ready?installation=complete"); console.log(r.status, await r.text());',
  ]),
  run([
    "kubectl",
    "-n",
    namespace,
    "exec",
    `${release}-postgres-0`,
    "--",
    "psql",
    "-U",
    "factory",
    "-d",
    "factory",
    "-tAc",
    "SELECT 'migrations=' || count(*) FROM kabiro.schema_migration; SELECT 'zero_tables=' || count(*) FROM pg_publication_tables WHERE pubname='kabiro_zero_publication'; SELECT 'max_connections=' || current_setting('max_connections');",
  ]),
  run([
    "kubectl",
    "-n",
    namespace,
    "exec",
    `deployment/${release}`,
    "--",
    "bun",
    "-e",
    'const text = await (await fetch("http://127.0.0.1:3000/metrics")).text(); console.log(text.split("\\n").filter((l) => l && !l.startsWith("#")).join(" | "));',
  ]),
]);

console.log(`Factory Cluster Status (${namespace}/${release} -> ${baseURL})`);
console.log("\n[Helm]");
console.log(helmList.ok ? helmList.stdout : helmList.stderr);
console.log("\n[Pods]");
console.log(pods.ok ? pods.stdout : pods.stderr);
console.log("\n[Health]");
console.log(readyResp.ok ? readyResp.stdout : readyResp.stderr);
console.log("\n[Database]");
console.log(dbStatus.ok ? dbStatus.stdout.replaceAll("\n", " | ") : dbStatus.stderr);
console.log("\n[Metrics]");
console.log(metricsResp.ok ? metricsResp.stdout : metricsResp.stderr);
