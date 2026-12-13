import { localBaseURL as baseURL, namespace, release, run as runLocal } from "./local-kube";

const run = (command: string[]) => runLocal(command, { allowFailure: true, captureStderr: true });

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
    "kabiro",
    "-d",
    "kabiro",
    "-tAc",
    "SELECT 'migrations=' || count(*) FROM kabiro.schema_migration; SELECT 'max_connections=' || current_setting('max_connections');",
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

console.log(`Kabiro Cluster Status (${namespace}/${release} -> ${baseURL})`);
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
