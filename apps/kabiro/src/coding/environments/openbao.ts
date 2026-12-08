import { z } from "zod";
import { type EnvironmentBundle, environmentBundle } from "#domain/project/environment";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

const storedEnvironment = z
  .object({
    commandID: z.uuid(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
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

export function createOpenBaoEnvironmentSecrets(input?: OpenBaoOptions): EnvironmentSecrets {
  return createTypedOpenBaoStore(
    storedEnvironment,
    (key) => {
      if (!/^projects\/[0-9a-f-]{36}\/(development|main-preview)\/[0-9a-f-]{36}$/.test(key))
        throw new Error("Invalid environment secret identity");
      return key;
    },
    input,
  );
}

export const emptyEnvironment: EnvironmentBundle = { variables: [] };
