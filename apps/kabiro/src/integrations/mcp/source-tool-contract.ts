export type MCPSourceTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaKey?: string;
  run(args: Record<string, unknown>): Promise<{ content: string; isError: boolean }>;
};
