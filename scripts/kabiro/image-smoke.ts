import { statSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const aot = resolve(root, "kabiro.aot");
statSync(aot);

const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, "--aot-program-file", aot], {
  cwd: root,
  env: { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" },
  timeout: 15_000,
});
if (
  exitCode === 0 ||
  stdout.toString().trim() ||
  !stderr.toString().includes("Configure KABIRO_STATE_DIRECTORY before Kubernetes startup")
)
  throw new Error("Installed Kabiro AOT bootstrap binary or configuration boundary failed");

for (const p of [
  "kabiro.aot",
  "doc-convert-NOTICES.txt",
  "apps/kabiro/dist",
  "/usr/local/bin/kabiro-doc-convert",
  "apps/kabiro/public",
  "packages/db/migrations/0001_baseline.sql",
  "templates",
  "/usr/local/bin/kabiro-substrate-control",
  "/usr/local/bin/kabiro-runtime-connector",
])
  statSync(resolve(root, p));
const converter = Bun.spawnSync(["/usr/local/bin/kabiro-doc-convert", "image-smoke"], {
  cwd: root,
  timeout: 15_000,
});
if (
  converter.exitCode !== 1 ||
  converter.stdout.toString().trim() ||
  converter.stderr.toString().trim() !== "File processing requires image, pdf, or still-thumb."
)
  throw new Error("Installed document converter binary failed its execution smoke test");
console.log(JSON.stringify({ kabiroImageSmoke: "ok" }));
