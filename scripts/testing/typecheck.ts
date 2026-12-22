import { resolve } from "node:path";
import { verificationEnvironment } from "./test-prerequisites";

const root = resolve(import.meta.dir, "../..");
const env = verificationEnvironment(process.env);
const child = Bun.spawn(
  ["tsc", "--noEmit", "--incremental", "--pretty", "false", ...process.argv.slice(2)],
  {
    cwd: root,
    env,
    stdout: "inherit",
    stderr: "inherit",
  },
);
process.exitCode = await child.exited;
