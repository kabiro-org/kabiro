import { z } from "zod";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../secrets/openbao";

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
