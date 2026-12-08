import { z } from "zod";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

const storedDeployTargetSecret = z
  .object({
    providerToken: z.string().max(65_536).optional(),
    runtimeSecrets: z
      .array(
        z.object({
          name: z.string().min(1).max(128),
          value: z.string().max(65_536),
        }),
      )
      .max(64)
      .default([]),
  })
  .strict();

export type StoredDeployTargetSecret = z.output<typeof storedDeployTargetSecret>;

export type DeployTargetSecretsStore = {
  readonly configured: boolean;
  read(key: string): Promise<StoredDeployTargetSecret | undefined>;
  create(key: string, value: StoredDeployTargetSecret): Promise<void>;
  renew?(): Promise<void>;
};

export function createOpenBaoDeployTargetSecrets(input?: OpenBaoOptions): DeployTargetSecretsStore {
  return createTypedOpenBaoStore(
    storedDeployTargetSecret,
    (key) => {
      if (!/^deploy-targets\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key)) {
        throw new Error("Invalid deploy target secret identity");
      }
      return key;
    },
    input,
  );
}

const storedDeployOidcKey = z
  .object({
    kid: z.string().min(4).max(64),
    privateKeyPem: z.string().min(64).max(16_384),
    publicJwk: z.record(z.string(), z.unknown()),
    previousPublicJwk: z.record(z.string(), z.unknown()).optional(),
    createdAt: z.string(),
  })
  .strict();

type StoredDeployOidcKey = z.output<typeof storedDeployOidcKey>;

export type DeployOidcKeyStore = {
  readonly configured: boolean;
  read(key: string): Promise<StoredDeployOidcKey | undefined>;
  create(key: string, value: StoredDeployOidcKey): Promise<void>;
};

export function createOpenBaoDeployOidcKeyStore(input?: OpenBaoOptions): DeployOidcKeyStore {
  return createTypedOpenBaoStore(
    storedDeployOidcKey,
    (key) => {
      if (key !== "deploy-oidc/signing-key") {
        throw new Error("Invalid deploy OIDC signing key identity");
      }
      return key;
    },
    input,
  );
}
