import { statSync } from "node:fs";
import { resolve } from "node:path";
import { runProcess } from "../kubernetes/command";

const root = process.cwd();
const aot = resolve(root, "kabiro.aot");
statSync(aot);

const { exitCode, stdout, stderr } = await runProcess(
  [process.execPath, "--aot-program-file", aot],
  {
    cwd: root,
    env: { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" },
  },
);
if (
  exitCode === 0 ||
  stdout.trim() ||
  !stderr.includes("Configure KABIRO_STATE_DIRECTORY before Kubernetes startup")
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
console.log(JSON.stringify({ kabiroImageSmoke: "ok" }));
