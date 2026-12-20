import type { ForgeRepository } from "./contracts";

/** Reads the owner and name from a Forge repository URL such as https://forge/owner/name.git. */
export function forgeRepositoryFromURL(
  value: string,
  invalid: () => Error = () => new Error("Project repository is not a Forge repository URL"),
): ForgeRepository {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalid();
  const parts = url.pathname
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  const owner = parts.at(-2);
  const name = parts.at(-1);
  if (!owner || !name || owner === "." || owner === ".." || name === "." || name === "..")
    throw invalid();
  return { owner, name };
}
