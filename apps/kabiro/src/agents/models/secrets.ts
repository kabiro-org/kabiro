import type { ModelConnectionMetadata } from "#domain/models";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

export type StoredModelConnection = ModelConnectionMetadata & {
  commandID: string;
  connectionID: string;
  fingerprint?: string | undefined;
  apiKey: string;
};
export type ModelSecrets = {
  readonly configured: boolean;
  read(key: string): Promise<StoredModelConnection | undefined>;
  create(key: string, value: StoredModelConnection): Promise<void>;
};
export function createOpenBaoModelSecrets(input?: OpenBaoOptions): ModelSecrets {
  return createTypedOpenBaoStore<StoredModelConnection>((key) => {
    if (!/^models\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
      throw new Error("Invalid model secret identity");
    return key;
  }, input);
}
