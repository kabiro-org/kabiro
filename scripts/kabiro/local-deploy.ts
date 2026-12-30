import {
  localBaseURL as baseURL,
  release as dep,
  elapsedSeconds,
  helm,
  kubectl,
  kubectlBun,
  namespace,
  run as runLocal,
  runStream,
} from "./local-kube";

const platform =
  process.env["KABIRO_LOCAL_PLATFORM"] ??
  (process.arch === "arm64" ? "linux/arm64" : "linux/amd64");
const skipPrecompress = process.env["KABIRO_SKIP_PRECOMPRESS"] ?? "0";
const stripTag = (img: string) => {
  const base = img.split("@")[0] ?? img;
  const colon = base.lastIndexOf(":");
  return colon > base.lastIndexOf("/") ? base.slice(0, colon) : base;
};

const totalStart = performance.now();
const currentImage =
  process.env["KABIRO_LOCAL_IMAGE"] ||
  (
    await kubectl([
      "get",
      "deployment",
      dep,
      "-o",
      "jsonpath={.spec.template.spec.containers[0].image}",
    ])
  ).stdout;
if (!currentImage)
  throw new Error(`Could not resolve current image for deployment/${dep} in ${namespace}`);
const [imageBase, helmUpgrade] = [stripTag(currentImage), process.argv.includes("--upgrade")];
const imageTag = `${imageBase}:local-dev`;

const buildStart = performance.now();
const pull = process.env["KABIRO_BUILD_PULL"] === "1" ? "--pull" : "--pull=false";
console.log(
  `[local-deploy] Building ${imageTag} (${platform}, skipPrecompress=${skipPrecompress}, upgrade=${helmUpgrade})…`,
);
await runStream([
  "docker",
  "buildx",
  "build",
  pull,
  "--platform",
  platform,
  "--push",
  "-f",
  "deploy/kabiro/Dockerfile",
  "--build-arg",
  `KABIRO_SKIP_PRECOMPRESS=${skipPrecompress}`,
  "-t",
  imageTag,
  ".",
]);
console.log(`[local-deploy] Build + push finished in ${elapsedSeconds(buildStart)}`);

const inspectStart = performance.now();
const rawDigest = (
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
const cleanDigest = rawDigest.replaceAll('"', "").trim();
if (!cleanDigest.startsWith("sha256:")) throw new Error(`Unexpected image digest: ${rawDigest}`);
const clusterImage = `${imageBase}@${cleanDigest}`;
const rawArtifacts = process.env["KABIRO_RUNTIME_ARTIFACTS"]?.trim();

const rolloutStart = performance.now();
if (helmUpgrade) {
  console.log(
    `[local-deploy] Running helm upgrade ${dep} -> ${clusterImage} (${elapsedSeconds(inspectStart)})`,
  );
  await helm(
    [
      "upgrade",
      dep,
      "deploy/helm/kabiro",
      "--reset-then-reuse-values",
      "--force-conflicts",
      "--set",
      `image=${clusterImage}`,
      ...(rawArtifacts ? ["--set-json", `runtimeArtifacts=${rawArtifacts}`] : []),
      "--wait",
      "--timeout",
      "5m",
    ],
    { stream: true },
  );
} else {
  console.log(
    `[local-deploy] Patching deployment/${dep} -> ${clusterImage} (${elapsedSeconds(inspectStart)})`,
  );
  await kubectl(["set", "image", `deployment/${dep}`, `kabiro=${clusterImage}`], { stream: true });
  await kubectl(["rollout", "status", `deployment/${dep}`, "--timeout=180s"], { stream: true });
}

const readyCheck = (
  await kubectlBun(
    'const r = await fetch("http://127.0.0.1:3000/health/ready?installation=complete", { signal: AbortSignal.timeout(10_000) }); if (!r.ok) process.exit(1); console.log(await r.text());',
  )
).stdout;
console.log(
  `[local-deploy] Rollout ready in ${elapsedSeconds(rolloutStart)} (total ${elapsedSeconds(totalStart)}) — ${baseURL} ${readyCheck}`,
);
