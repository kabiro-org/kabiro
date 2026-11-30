import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";

export const runtimeArtifactNames = [
  "runtime-host",
  "browser-tools",
  "developer-ide",
  "substrate-runtime",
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
    KABIRO_RUNTIME_HOST_IMAGE: artifacts["runtime-host"],
    KABIRO_BROWSER_TOOLS_IMAGE: artifacts["browser-tools"],
    KABIRO_DEVELOPER_IDE_IMAGE: artifacts["developer-ide"],
    KABIRO_STARTER_IMAGES: JSON.stringify({
      platform: `linux/${architecture}`,
      development: artifacts["starter-work"],
      postgres: artifacts["starter-postgres"],
    }),
  };
}

export function localRuntimeDefaults(
  published: RuntimeArtifacts | null,
  bootstrap: { runtimeImage: string; browserImage: string } | null,
) {
  return {
    runtimeImage: published?.["runtime-host"] ?? bootstrap?.runtimeImage,
    browserImage: published?.["browser-tools"] ?? bootstrap?.browserImage,
  };
}

// Publish one complete generation atomically. These are defaults for future
// creates; persisted Runtime Attempts keep their own immutable image references.
export async function installRuntimeArtifacts(directory: string, bundle: unknown) {
  const references = runtimeArtifactsSchema.parse(bundle);
  const destination = resolve(directory, "runtime-artifacts.json");
  const temporary = `${destination}.${crypto.randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(references), { mode: 0o600, flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return references;
}

// A normal restart reuses immutable artifacts. Publication is explicit, not a
// side effect of opening Factory. Only a missing bundle permits first-install publication.
export async function publishedRuntimeArtifacts(directory: string) {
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
