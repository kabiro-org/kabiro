import { z } from "zod";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";

const mcpSecret = z
  .object({
    connectionId: z.uuid(),
    commandId: z.uuid(),
    digest: z.string(),
    material: z.record(z.string(), z.unknown()),
  })
  .strict();
export type MCPSecret = z.infer<typeof mcpSecret>;
export type MCPSecrets = {
  configured: boolean;
  read(key: string): Promise<MCPSecret | undefined>;
  create(key: string, value: MCPSecret): Promise<void>;
};
export function createMCPSecrets(options?: OpenBaoOptions): MCPSecrets {
  return createTypedOpenBaoStore(
    mcpSecret,
    (key) => {
      if (!/^mcp\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(key))
        throw new Error("Invalid MCP credential identity");
      return key;
    },
    options,
  );
}
