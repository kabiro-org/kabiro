import {
  localBaseURL as baseURL,
  kubectl,
  kubectlBun,
  kubectlPsql,
  namespace,
  release,
  run as runLocal,
} from "./local-kube";

const opts = { allowFailure: true, captureStderr: true } as const;
const [helmList, pods, readyResp, dbStatus, metricsResp] = await Promise.all([
  runLocal(["helm", "-n", namespace, "list", "-f", `^${release}$`], opts),
  kubectl(["get", "pods", "-o", "wide"], opts),
  kubectlBun(
    'const r = await fetch("http://127.0.0.1:3000/health/ready?installation=complete", { signal: AbortSignal.timeout(10_000) }); console.log(r.status, await r.text());',
    opts,
  ),
  kubectlPsql("SELECT 'max_connections=' || current_setting('max_connections');", opts),
  kubectlBun(
    'const t = await (await fetch("http://127.0.0.1:3000/metrics", { signal: AbortSignal.timeout(10_000) })).text(); console.log(t.split("\\n").filter((l) => l && !l.startsWith("#")).join(" | "));',
    opts,
  ),
]);

console.log(`Kabiro Cluster Status (${namespace}/${release} -> ${baseURL})`);
for (const [label, res, fmt] of [
  ["Helm", helmList],
  ["Pods", pods],
  ["Health", readyResp],
  ["Database", dbStatus, (s: string) => s.replaceAll("\n", " | ")],
  ["Metrics", metricsResp],
] as const) {
  console.log(`\n[${label}]\n${res.ok ? (fmt ? fmt(res.stdout) : res.stdout) : res.stderr}`);
}
