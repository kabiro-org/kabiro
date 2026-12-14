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

type ObservedBranch = { name: string; headSha: string; observedAt: number };
const MAX_OBSERVED_BRANCHES = 256;
const observedBranches = new WeakMap<object, Map<string, ObservedBranch>>();

export function recordObservedBranch(
  forge: object,
  repository: ForgeRepository,
  branch: { name: string; headSha: string },
) {
  let map = observedBranches.get(forge);
  if (!map) {
    map = new Map();
    observedBranches.set(forge, map);
  }
  const key = `${repository.owner}/${repository.name}`;
  map.delete(key);
  if (map.size >= MAX_OBSERVED_BRANCHES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { name: branch.name, headSha: branch.headSha, observedAt: Date.now() });
}

export function consumeObservedBranch(
  forge: object,
  repository: ForgeRepository,
  sinceMs: number,
): { name: string; headSha: string } | undefined {
  const map = observedBranches.get(forge);
  const key = `${repository.owner}/${repository.name}`;
  const entry = map?.get(key);
  if (!entry || entry.observedAt < sinceMs) return undefined;
  map?.delete(key);
  return { name: entry.name, headSha: entry.headSha };
}
