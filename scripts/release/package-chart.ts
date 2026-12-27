import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { runtimeArtifactsSchema, runtimeImageReference } from "../kabiro/artifacts";
import { runProcess } from "../kubernetes/command";

const releaseSchema = z.strictObject({
  version: z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9.-]+)?$/),
  kabiroImage: runtimeImageReference,
});

function replaceOnce(text: string, pattern: RegExp, replacement: string, label: string) {
  if (!pattern.test(text)) throw new Error(`The chart has no ${label} line to set`);
  return text.replace(pattern, replacement);
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      "kabiro-image": { type: "string" },
      artifacts: { type: "string" },
      output: { type: "string", default: "." },
    },
  });
  if (!values.version || !values["kabiro-image"] || !values.artifacts)
    throw new Error(
      "Usage: package-chart --version VERSION --kabiro-image REF@sha256:... --artifacts FILE [--output DIR]",
    );
  const release = releaseSchema.parse({
    version: values.version,
    kabiroImage: values["kabiro-image"],
  });
  const artifacts = runtimeArtifactsSchema.parse(
    JSON.parse(await readFile(values.artifacts, "utf8")),
  );
  const [root, output] = [resolve(import.meta.dir, "../.."), resolve(values.output)];
  const staging = await mkdtemp(join(tmpdir(), "kabiro-native-chart-"));
  const chartDir = join(staging, "kabiro");
  try {
    await mkdir(output, { recursive: true });
    await cp(join(root, "deploy/helm/kabiro"), chartDir, { recursive: true });
    const [rawChart, rawValues] = await Promise.all([
      readFile(join(chartDir, "Chart.yaml"), "utf8"),
      readFile(join(chartDir, "values.yaml"), "utf8"),
    ]);
    const catalog = `${JSON.stringify(artifacts, null, 2)}\n`;
    await Promise.all([
      writeFile(
        join(chartDir, "Chart.yaml"),
        replaceOnce(
          replaceOnce(rawChart, /^version: .*$/m, `version: ${release.version}`, "version"),
          /^appVersion: .*$/m,
          `appVersion: ${release.version}`,
          "appVersion",
        ),
      ),
      writeFile(
        join(chartDir, "values.yaml"),
        replaceOnce(rawValues, /^image: ""$/m, `image: "${release.kabiroImage}"`, "image"),
      ),
      writeFile(join(chartDir, "runtime-artifacts.json"), catalog),
    ]);
    const pkg = await runProcess(["helm", "package", chartDir, "--destination", output], {
      stdout: "inherit",
      stderr: "inherit",
    });
    if (pkg.exitCode !== 0) throw new Error("helm package failed");
    await writeFile(join(output, `kabiro-runtime-artifacts-${release.version}.json`), catalog);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
