import { resolve } from "node:path";
import { requireAvailableRuntimeArtifacts } from "./artifact-availability";
import { publishedRuntimeArtifacts } from "./artifacts";

const root = resolve(import.meta.dir, "../..");
const directory = resolve(process.env["KABIRO_STATE_DIRECTORY"] || resolve(root, ".kabiro"));
const artifacts = await publishedRuntimeArtifacts(directory);
if (!artifacts)
  throw new Error(
    "Publish the complete runtime artifact set before building a local distribution image",
  );
await requireAvailableRuntimeArtifacts(artifacts);
const child = Bun.spawn(
  [
    "docker",
    "buildx",
    "build",
    "--load",
    "--file",
    "deploy/kabiro/Dockerfile",
    "--tag",
    process.env["KABIRO_IMAGE"] || "kabiro:local",
    "--build-arg",
    `KABIRO_RUNTIME_ARTIFACTS=${JSON.stringify(artifacts)}`,
    ".",
  ],
  { cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit" },
);
process.exitCode = await child.exited;
