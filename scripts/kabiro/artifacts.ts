import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

export const runtimeArtifactNames = [
  "runtime-host",
  "browser-tools",
  "developer-ide",
  "starter-work",
  "starter-postgres",
] as const;

export const runtimeImageReference = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9.:-]*\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/)
  .refine(
    (value) =>
      value
        .slice(0, value.indexOf("@"))
        .split("/")
        .slice(1)
        .every((part) => part !== "" && part !== "." && part !== ".."),
    "Runtime images need a qualified registry and canonical repository path",
  );
export const runtimeArtifactsSchema = z.record(z.enum(runtimeArtifactNames), runtimeImageReference);
export type RuntimeArtifacts = z.infer<typeof runtimeArtifactsSchema>;

export function runtimeArtifactEnvironment(
  artifacts: RuntimeArtifacts,
  architecture: "amd64" | "arm64",
) {
  return {
    KABIRO_BROWSER_TOOLS_IMAGE: artifacts["browser-tools"],
    KABIRO_STARTER_IMAGES: JSON.stringify({
      platform: `linux/${architecture}`,
      development: artifacts["starter-work"],
      postgres: artifacts["starter-postgres"],
    }),
  };
}

// A normal restart reuses immutable artifacts. Publication is explicit, not a
// side effect of opening Kabiro. Only a missing bundle permits first-install publication.
async function publishedRuntimeArtifacts(directory: string) {
  const bundle = await readFile(resolve(directory, "runtime-artifacts.json"), "utf8").catch(
    (cause: NodeJS.ErrnoException) => {
      if (cause.code === "ENOENT") return null;
      throw cause;
    },
  );
  return bundle === null ? null : runtimeArtifactsSchema.parse(JSON.parse(bundle));
}

export async function requirePublishedRuntimeArtifacts(directory: string) {
  const artifacts = await publishedRuntimeArtifacts(directory);
  if (!artifacts)
    throw new Error("Publish the complete runtime-artifacts.json bundle before startup or proof");
  return artifacts;
}
