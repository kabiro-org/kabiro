import { z } from "zod";
import { type EnvironmentBundle, environmentBundle } from "#domain/project";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

const storedEnvironment = z
  .object({
    commandID: z.uuid(),
    fingerprint: z.string().optional(),
    bundle: environmentBundle,
  })
  .strict();
export type StoredEnvironment = z.output<typeof storedEnvironment>;
export type EnvironmentSecrets = {
  readonly configured: boolean;
  read(key: string): Promise<StoredEnvironment | undefined>;
  create(key: string, value: StoredEnvironment): Promise<void>;
  renew?(): Promise<void>;
};

const MAX_ENV_SECRET_CACHE = 128;

export function createOpenBaoEnvironmentSecrets(input?: OpenBaoOptions): EnvironmentSecrets {
  const store = createTypedOpenBaoStore(
    storedEnvironment,
    (key) => {
      if (!/^projects\/[0-9a-f-]{36}\/(development|main-preview)\/[0-9a-f-]{36}$/.test(key))
        throw new Error("Invalid environment secret identity");
      return key;
    },
    input,
  );
  // Environment secret keys are immutable (written once with cas: 0 under a fresh
  // commandID UUID), so caching confirmed reads eliminates 3x redundant OpenBao
  // HTTPS round-trips on multi-container Actor boot and every Agents Studio turn.
  const cache = new Map<string, StoredEnvironment>();
  const inflight = new Map<string, Promise<StoredEnvironment | undefined>>();
  const remember = (key: string, value: StoredEnvironment) => {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= MAX_ENV_SECRET_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
  };
  return {
    get configured() {
      return store.configured;
    },
    async read(key: string) {
      const cached = cache.get(key);
      if (cached) {
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }
      const pending = inflight.get(key);
      if (pending) return pending;
      const promise = store
        .read(key)
        .then((value) => {
          if (value) remember(key, value);
          return value;
        })
        .finally(() => {
          if (inflight.get(key) === promise) inflight.delete(key);
        });
      inflight.set(key, promise);
      return promise;
    },
    async create(key: string, value: StoredEnvironment) {
      await store.create(key, value);
      remember(key, value);
    },
    ...(store.renew ? { renew: () => store.renew?.() ?? Promise.resolve() } : {}),
  };
}

export const emptyEnvironment: EnvironmentBundle = { variables: [] };
