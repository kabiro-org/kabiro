import { z } from "zod";
import { trimmed } from "../schema-primitives";

const repositoryPath = trimmed(500).refine(
  (value) => !value.startsWith("/") && !value.split("/").includes(".."),
  { message: "Path must stay within the Project repository" },
);

const projectInput = z.strictObject({
  slug: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9-]{1,62}$/),
  name: trimmed(200),
  repositoryUrl: z.url(),
  defaultBranch: trimmed(200).refine((v) => !v.startsWith("-") && !v.includes("..")),
  actorTemplatePath: repositoryPath,
});

export function createRegisterProjectInput(localRepositoryOrigin?: string) {
  return projectInput.extend({
    repositoryUrl: z.url().refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        (url.protocol === "https:" ||
          url.protocol === "file:" ||
          url.origin === localRepositoryOrigin) &&
        !url.username &&
        !url.password
      );
    }, "Repository URL must use HTTPS, the configured local repository origin, or a local file URL without credentials"),
  });
}

export const registerProjectInput = createRegisterProjectInput();
export type RegisterProjectInput = z.infer<typeof registerProjectInput>;
