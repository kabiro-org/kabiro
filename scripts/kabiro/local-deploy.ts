import {
  localBaseURL as baseURL,
  release as deployment,
  elapsedSeconds,
  kenv,
  kubectl,
  kubectlJsonpath,
  kubectlRollout,
  kubectlStreaming,
  namespace,
  run as runLocal,
  runStreaming,
} from "./local-kube";

const platform =
  process.env["KABIRO_LOCAL_PLATFORM"] ??
  (process.arch === "arm64" ? "linux/arm64" : "linux/amd64");
const skipPrecompress = process.env["KABIRO_SKIP_PRECOMPRESS"] ?? "0";

function stripTagOrDigest(image: string) {
  const withoutDigest = image.split("@")[0] ?? image;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
}

const totalStart = performance.now();

let imageBase = process.env["KABIRO_LOCAL_IMAGE"]
  ? stripTagOrDigest(process.env["KABIRO_LOCAL_IMAGE"])
  : "";
if (!imageBase) {
  const currentImage = await kubectlJsonpath(
    ["deployment", deployment],
    "{.spec.template.spec.containers[0].image}",
  );
  if (!currentImage) {
    throw new Error(`Could not resolve current image for deployment/${deployment} in ${namespace}`);
  }
  imageBase = stripTagOrDigest(currentImage);
}
const imageTag = `${imageBase}:local-dev`;

let runtimeArtifacts = process.env["KABIRO_RUNTIME_ARTIFACTS"];
if (!runtimeArtifacts) {
  const pod = await kubectlJsonpath(
    ["pod", "-l", "app.kubernetes.io/component=kabiro"],
    "{.items[0].metadata.name}",
  );
  if (!pod) throw new Error(`No running kabiro pod found in namespace ${namespace}`);
  runtimeArtifacts = (
    await kubectl(["exec", pod, "--", "cat", "/opt/kabiro/runtime-artifacts.json"])
  ).stdout;
}

const buildStart = performance.now();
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

const inspectStart = performance.now();
const digest = (
  await runLocal(
    [
      "docker",
      "buildx",
      "imagetools",
      "inspect",
      imageTag,
      "--format",
      "{{json .Manifest.Digest}}",
    ],
    { env: process.env },
  )
).stdout;
const cleanDigest = digest.replaceAll('"', "").trim();
if (!cleanDigest.startsWith("sha256:")) {
  throw new Error(`Unexpected image digest: ${digest}`);
}
const clusterImage = `${imageBase}@${cleanDigest}`;

const parsedArtifacts = JSON.parse(runtimeArtifacts) as Record<string, string>;
const developerIdeImage = parsedArtifacts["developer-ide"];

const rolloutStart = performance.now();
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
  await kubectlStreaming(["set", "image", `deployment/${deployment}`, `kabiro=${clusterImage}`]);
  await kubectlRollout(deployment, { streaming: true });
}

const readyCheck = (
  await kubectl([
    "exec",
    `deployment/${deployment}`,
    "--",
    "bun",
    "-e",
    'const r = await fetch("http://127.0.0.1:3000/health/ready?installation=complete"); if (!r.ok) process.exit(1); console.log(await r.text());',
  ])
).stdout;
console.log(
  `[local-deploy] Rollout ready in ${elapsedSeconds(rolloutStart)} (total ${elapsedSeconds(totalStart)}) — ${baseURL} ${readyCheck}`,
);
