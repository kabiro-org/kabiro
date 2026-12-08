import { z } from "zod";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

const credential = z
  .object({ username: z.string(), password: z.string(), token: z.string().optional() })
  .strict();
export type ReleaseCredential = z.output<typeof credential>;
export type ReleaseSecrets = {
  configured: boolean;
  read(key: string): Promise<ReleaseCredential | undefined>;
  create(key: string, value: ReleaseCredential): Promise<void>;
};
export function createReleaseSecrets(options?: OpenBaoOptions): ReleaseSecrets {
  return createTypedOpenBaoStore(credential, undefined, options);
}
