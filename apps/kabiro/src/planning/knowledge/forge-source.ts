import type { ForgeRepository } from "#forge/contracts";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { CommandError } from "../../shared/command-error";

export function kabiroForgeSource(
  value: string,
  apiURL: string,
  allowedOwner: string,
  publicURL?: string,
): ForgeRepository {
  return boundForgeRepositoryFromURL(
    value,
    { apiURL, publicURL, owner: allowedOwner },
    () =>
      new CommandError("forbidden", "Project source must belong to the configured Kabiro Forgejo."),
  );
}
