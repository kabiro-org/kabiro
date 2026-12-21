import type { EnvironmentBundle } from "#domain/project";
import {
  createTypedOpenBaoStore,
  type OpenBaoOptions,
  type TypedOpenBaoStore,
} from "../../platform/secrets/openbao";

export type StoredEnvironment = {
  commandID: string;
  fingerprint?: string | undefined;
  bundle: EnvironmentBundle;
};
export type EnvironmentSecrets = Pick<
  TypedOpenBaoStore<StoredEnvironment>,
  "configured" | "read" | "create"
> & { renew?(): Promise<void> };

export const createOpenBaoEnvironmentSecrets = (input?: OpenBaoOptions): EnvironmentSecrets =>
  createTypedOpenBaoStore<StoredEnvironment>((key) => {
    if (!/^projects\/[0-9a-f-]{36}\/(development|main-preview)\/[0-9a-f-]{36}$/.test(key))
      throw new Error("Invalid environment secret identity");
    return key;
  }, input);

export const emptyEnvironment: EnvironmentBundle = { variables: [] };
