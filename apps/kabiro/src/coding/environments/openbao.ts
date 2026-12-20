import type { EnvironmentBundle } from "#domain/project";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

export type StoredEnvironment = {
  commandID: string;
  fingerprint?: string | undefined;
  bundle: EnvironmentBundle;
};
export type EnvironmentSecrets = {
  readonly configured: boolean;
  read(key: string, signal?: AbortSignal): Promise<StoredEnvironment | undefined>;
  create(key: string, value: StoredEnvironment): Promise<void>;
  renew?(): Promise<void>;
};

export function createOpenBaoEnvironmentSecrets(input?: OpenBaoOptions): EnvironmentSecrets {
  const store = createTypedOpenBaoStore<StoredEnvironment>((key) => {
    if (!/^projects\/[0-9a-f-]{36}\/(development|main-preview)\/[0-9a-f-]{36}$/.test(key))
      throw new Error("Invalid environment secret identity");
    return key;
  }, input);
  return {
    get configured() {
      return store.configured;
    },
    read: (key, signal) => store.read(key, signal),
    create: (key, value) => store.create(key, value),
    ...(store.renew ? { renew: () => store.renew?.() ?? Promise.resolve() } : {}),
  };
}

export const emptyEnvironment: EnvironmentBundle = { variables: [] };
