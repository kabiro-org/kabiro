import { z } from "zod";
import { modelConnectionMetadata, modelConnectionWrite } from "#domain/models";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

const storedModelConnection = modelConnectionMetadata
  .extend({
    commandID: z.uuid(),
    connectionID: z.uuid(),
    fingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    apiKey: modelConnectionWrite.shape.apiKey,
  })
  .strict();
export type StoredModelConnection = z.output<typeof storedModelConnection>;
export type ModelSecrets = {
  readonly configured: boolean;
  read(key: string): Promise<StoredModelConnection | undefined>;
  create(key: string, value: StoredModelConnection): Promise<void>;
};
export function createOpenBaoModelSecrets(input?: OpenBaoOptions): ModelSecrets {
  return createTypedOpenBaoStore(
    storedModelConnection,
    (key) => {
      if (!/^models\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
        throw new Error("Invalid model secret identity");
      return key;
    },
    input,
  );
}
