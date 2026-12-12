import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { type EnvironmentBundle, environmentBundle, environmentWrite } from "#domain/project";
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

export function environmentBundleFingerprint(
  signingKey: string,
  input: {
    commandID: string;
    version: number;
    variables: EnvironmentBundle["variables"];
  },
): string {
  return createHmac("sha256", signingKey)
    .update(
      JSON.stringify(
        environmentWrite.parse({
          commandID: input.commandID,
          version: input.version,
          variables: input.variables,
        }),
      ),
    )
    .digest("hex");
}

export function sameHexDigest(actual: string, expected: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(actual) || !/^[0-9a-f]{64}$/.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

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
