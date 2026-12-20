import type { ForgeRepository } from "#forge/contracts";
import { forgeRepositoryFromURL } from "#forge/repository";
import { CommandError } from "../../shared/command-error";

export function kabiroForgeSource(value: string): ForgeRepository {
  return forgeRepositoryFromURL(
    value,
    () =>
      new CommandError("forbidden", "Project source must belong to the configured Kabiro Forgejo."),
  );
}
