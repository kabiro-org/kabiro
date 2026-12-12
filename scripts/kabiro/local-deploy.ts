import { resolve } from "node:path";

const kubeconfig = process.env["KUBECONFIG"] ?? resolve(".kabiro/local-cluster.kubeconfig");
const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
const deployment = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "kabiro";
const platform =
  process.env["KABIRO_LOCAL_PLATFORM"] ??
  (process.arch === "arm64" ? "linux/arm64" : "linux/amd64");
const baseURL = process.env["KABIRO_LOCAL_URL"] ?? "https://kabiro.local";
const skipPrecompress = process.env["KABIRO_SKIP_PRECOMPRESS"] ?? "1";

function stripTagOrDigest(image: string) {
  const withoutDigest = image.split("@")[0] ?? image;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon > lastSlash) return withoutDigest.slice(0, lastColon);
  return withoutDigest;
}

function elapsedSeconds(since: number) {
  return `${((Date.now() - since) / 1000).toFixed(1)}s`;
}

async function run(command: string[], env: Record<string, string | undefined> = process.env) {
  const proc = Bun.spawn(command, {
    env,
    stdin: "inherit",
    stdout: "pipe",
    stderr: "inherit",
  });
  const stdout = await new Response(proc.stdout).text();
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${command.join(" ")}`);
  }
  return stdout.trim();
}

async function runStreaming(
  command: string[],
  env: Record<string, string | undefined> = process.env,
) {
  const proc = Bun.spawn(command, {
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${command.join(" ")}`);
  }
}

const totalStart = Date.now();
const kenv = { ...process.env, KUBECONFIG: kubeconfig };

let imageBase = process.env["KABIRO_LOCAL_IMAGE"]
  ? stripTagOrDigest(process.env["KABIRO_LOCAL_IMAGE"])
  : "";
if (!imageBase) {
  const currentImage = await run(
    [
      "kubectl",
      "-n",
      namespace,
      "get",
      "deployment",
      deployment,
      "-o",
      "jsonpath={.spec.template.spec.containers[0].image}",
    ],
    kenv,
  );
  if (!currentImage) {
    throw new Error(`Could not resolve current image for deployment/${deployment} in ${namespace}`);
  }
  imageBase = stripTagOrDigest(currentImage);
}
const imageTag = `${imageBase}:local-dev`;

let runtimeArtifacts = process.env["KABIRO_RUNTIME_ARTIFACTS"];
if (!runtimeArtifacts) {
  const pod = await run(
    [
      "kubectl",
      "-n",
      namespace,
      "get",
      "pod",
      "-l",
      "app.kubernetes.io/component=kabiro",
      "-o",
      "jsonpath={.items[0].metadata.name}",
    ],
    kenv,
  );
  if (!pod) throw new Error(`No running kabiro pod found in namespace ${namespace}`);
  runtimeArtifacts = await run(
    ["kubectl", "-n", namespace, "exec", pod, "--", "cat", "/opt/kabiro/runtime-artifacts.json"],
    kenv,
  );
}

const buildStart = Date.now();
const helmUpgrade = process.argv.includes("--upgrade");
const pullFlag = process.env["KABIRO_BUILD_PULL"] === "1" ? ["--pull"] : ["--pull=false"];
console.log(
  `[local-deploy] Building ${imageTag} (${platform}, skipPrecompress=${skipPrecompress}, upgrade=${helmUpgrade})…`,
);
await runStreaming([
  "docker",
  "buildx",
  "build",
  ...pullFlag,
  "--platform",
  platform,
  "--push",
  "-f",
  "deploy/kabiro/Dockerfile",
  "--build-arg",
  `KABIRO_SKIP_PRECOMPRESS=${skipPrecompress}`,
  "--build-arg",
  `KABIRO_RUNTIME_ARTIFACTS=${runtimeArtifacts}`,
  "-t",
  imageTag,
  ".",
]);
console.log(`[local-deploy] Build + push finished in ${elapsedSeconds(buildStart)}`);

const inspectStart = Date.now();
const digest = await run([
  "docker",
  "buildx",
  "imagetools",
  "inspect",
  imageTag,
  "--format",
  "{{json .Manifest.Digest}}",
]);
const cleanDigest = digest.replaceAll('"', "").trim();
if (!cleanDigest.startsWith("sha256:")) {
  throw new Error(`Unexpected image digest: ${digest}`);
}
const clusterImage = `${imageBase}@${cleanDigest}`;

const parsedArtifacts = JSON.parse(runtimeArtifacts) as Record<string, string>;
const developerIdeImage = parsedArtifacts["developer-ide"];

const rolloutStart = Date.now();
if (helmUpgrade) {
  console.log(
    `[local-deploy] Running helm upgrade ${deployment} -> ${clusterImage} (${elapsedSeconds(inspectStart)})`,
  );
  await runStreaming(
    [
      "helm",
      "upgrade",
      deployment,
      "deploy/helm/kabiro",
      "-n",
      namespace,
      "--reset-then-reuse-values",
      "--set",
      `image=${clusterImage}`,
      ...(developerIdeImage ? ["--set", `developerIDE.image=${developerIdeImage}`] : []),
      "--wait",
      "--timeout",
      "5m",
    ],
    kenv,
  );
  await runStreaming(["helm", "test", deployment, "-n", namespace], kenv);
} else {
  console.log(
    `[local-deploy] Patching deployment/${deployment} -> ${clusterImage} (${elapsedSeconds(inspectStart)})`,
  );
  await runStreaming(
    [
      "kubectl",
      "-n",
      namespace,
      "set",
      "image",
      `deployment/${deployment}`,
      `kabiro=${clusterImage}`,
    ],
    kenv,
  );
  await runStreaming(
    ["kubectl", "-n", namespace, "rollout", "status", `deployment/${deployment}`, "--timeout=180s"],
    kenv,
  );
}

const readyCheck = await run(
  [
    "kubectl",
    "-n",
    namespace,
    "exec",
    `deployment/${deployment}`,
    "--",
    "bun",
    "-e",
    'const r = await fetch("http://127.0.0.1:3000/health/ready?installation=complete"); if (!r.ok) process.exit(1); console.log(await r.text());',
  ],
  kenv,
);
console.log(
  `[local-deploy] Rollout ready in ${elapsedSeconds(rolloutStart)} (total ${elapsedSeconds(totalStart)}) — ${baseURL} ${readyCheck}`,
);
