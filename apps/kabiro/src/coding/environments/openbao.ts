import type { EnvironmentBundle } from "#domain/project";
import {
  createTypedOpenBaoStore,
  type OpenBaoOptions,
  type TypedOpenBaoStore,
} from "../../platform/secrets/openbao";

export type StoredEnvironment = { bundle: EnvironmentBundle };
export type EnvironmentSecrets = Pick<TypedOpenBaoStore<StoredEnvironment>, "configured" | "read"> &
  Partial<Pick<TypedOpenBaoStore<StoredEnvironment>, "put" | "create" | "delete" | "renew">>;

export const createOpenBaoEnvironmentSecrets = (input?: OpenBaoOptions): EnvironmentSecrets =>
  createTypedOpenBaoStore<StoredEnvironment>(undefined, input);

export const emptyEnvironment: EnvironmentBundle = { variables: [] };
