import { statSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const aot = resolve(root, "kabiro.aot");
statSync(aot);

const startup = Bun.spawn([process.execPath, "--aot-program-file", aot], {
  cwd: root,
  env: { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" },
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
});
const [exit, stdout, stderr] = await Promise.all([
  startup.exited,
  new Response(startup.stdout).text(),
  new Response(startup.stderr).text(),
]);
if (
  exit === 0 ||
  stdout.trim() ||
  !stderr.includes("Configure KABIRO_STATE_DIRECTORY before Kubernetes startup")
)
  throw new Error("Installed Kabiro AOT bootstrap binary or configuration boundary failed");

for (const p of [
  "kabiro.aot",
  "apps/kabiro/dist",
  "apps/kabiro/dist/conversion-worker.js",
  "apps/kabiro/public",
  "packages/db/migrations/0001_baseline.sql",
  "templates",
  "/usr/local/bin/kabiro-substrate-control",
  "/usr/local/bin/kabiro-runtime-connector",
])
  statSync(resolve(root, p));
if (Bun.spawnSync(["kubectl", "version", "--client"], { stderr: "inherit" }).exitCode !== 0)
  throw new Error("kubectl does not start in Kabiro image");
console.log(JSON.stringify({ kabiroImageSmoke: "ok" }));
