import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  assignKabiroEpicCommand,
  createKabiroEpicCommand,
  createKabiroTicketCommand,
  openKabiroViewCommand,
  updateKabiroTicketCommand,
} from "./kabiro-actions";
import { registerKabiroReadTools } from "./kabiro-read-tools";
import {
  canCreateKabiroTicket,
  type KabiroMCPInput,
  kabiroAssignEpicInput,
  kabiroCreateEpicInput,
  kabiroCreateTicketInput,
  kabiroOpenViewInput,
  kabiroRouteToWorkerInput,
  kabiroStopWorkerInput,
  kabiroUpdateTicketInput,
  kabiroWorkerStatusInput,
} from "./kabiro-schemas";
import { registerKabiroPlanningTools, registerKabiroWorkerTools } from "./kabiro-worker-tools";
import type { MCPSourceTool } from "./source-tool-contract";

export {
  assignKabiroEpicCommand,
  canCreateKabiroTicket,
  createKabiroEpicCommand,
  createKabiroTicketCommand,
  kabiroAssignEpicInput,
  kabiroCreateEpicInput,
  kabiroCreateTicketInput,
  kabiroOpenViewInput,
  kabiroRouteToWorkerInput,
  kabiroStopWorkerInput,
  kabiroUpdateTicketInput,
  kabiroWorkerStatusInput,
  openKabiroViewCommand,
  updateKabiroTicketCommand,
};

/** A real SDK MCP server, scoped to one admitted turn, not another public service. */
export async function connectKabiroMCP(input: KabiroMCPInput) {
  const server = new McpServer({ name: "kabiro", version: "1.0.0" });
  registerKabiroReadTools(server, input);
  if (canCreateKabiroTicket(input.turn)) {
    registerKabiroPlanningTools(server, input);
    registerKabiroWorkerTools(server, input);
  }

  const client = new Client({ name: "kabiro-project-chat", version: "1.0.0" });
  const [outbound, inbound] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  };
  try {
    await server.connect(inbound);
    await client.connect(outbound, { signal: input.signal });
    const catalog = await client.listTools(undefined, { signal: input.signal });
    const tools: MCPSourceTool[] = catalog.tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? tool.name,
      inputSchema: tool.inputSchema,
      async run(args) {
        input.signal.throwIfAborted();
        await input.authorize();
        const response = await client.callTool(
          { name: tool.name, arguments: args },
          { signal: input.signal },
        );
        await input.authorize();
        const content = response.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        return { content, isError: response.isError === true };
      },
    }));
    return { tools, close };
  } catch (cause) {
    await close();
    throw cause;
  }
}
