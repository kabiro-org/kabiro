import { z } from "zod";

export const runtimeImageReference = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9.:-]*\/[a-z0-9][a-z0-9._/-]*@sha256:[a-f0-9]{64}$/)
  .refine(
    (v) =>
      v
        .slice(0, v.indexOf("@"))
        .split("/")
        .slice(1)
        .every((p) => p !== "" && p !== "." && p !== ".."),
    "Runtime images need a qualified registry and canonical repository path",
  );
export const runtimeArtifactsSchema = z.record(
  z.enum(["runtime-host", "browser-tools", "starter-work", "starter-postgres"]),
  runtimeImageReference,
);
export type RuntimeArtifacts = z.infer<typeof runtimeArtifactsSchema>;

export const runtimeArtifactEnvironment = (
  artifacts: RuntimeArtifacts,
  arch: "amd64" | "arm64",
) => ({
  KABIRO_BROWSER_TOOLS_IMAGE: artifacts["browser-tools"],
  KABIRO_STARTER_IMAGES: JSON.stringify({
    platform: `linux/${arch}`,
    development: artifacts["starter-work"],
    postgres: artifacts["starter-postgres"],
  }),
});
