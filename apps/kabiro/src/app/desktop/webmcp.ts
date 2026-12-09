type WebMCPToolDefinition = {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  execute: (args?: Record<string, unknown>) => Promise<unknown> | unknown;
};

type BrowserModelContext = {
  registerTool?: (tool: WebMCPToolDefinition) => void;
  unregisterTool?: (name: string) => void;
};

type DesktopWebMCPView = "home" | "wiki" | "ide" | "preview" | "agents" | "system" | "settings";

export type DesktopWebMCPHandlers = {
  getContext: () => Promise<Record<string, unknown>>;
  navigate: (view: DesktopWebMCPView) => { navigated?: string; error?: string };
  openLocalConnect: () => { navigated?: string; error?: string };
};

/**
 * Registers high-level browser-tab navigation and context tools on navigator.modelContext
 * (WebMCP) when supported by the host browser. No-ops cleanly on SSR and standard browsers.
 */
export function registerDesktopWebMCP(handlers: DesktopWebMCPHandlers): () => void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return () => {};
  const ctx = (navigator as Navigator & { modelContext?: BrowserModelContext }).modelContext;
  if (!ctx?.registerTool) return () => {};

  const tools: WebMCPToolDefinition[] = [
    {
      name: "kabiro_get_context",
      description:
        "Return the currently active Kabiro Project, Ticket, Change, Workspace, and MCP endpoint URL in this browser tab.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({
        ...(await handlers.getContext()),
        mcpUrl: `${window.location.origin}/api/mcp`,
      }),
    },
    {
      name: "kabiro_navigate",
      description:
        "Navigate the active Kabiro browser tab to a workspace surface (home, wiki, ide, preview, agents, system, settings, or connect).",
      inputSchema: {
        type: "object",
        properties: {
          view: {
            type: "string",
            enum: ["home", "wiki", "ide", "preview", "agents", "system", "settings", "connect"],
          },
        },
        required: ["view"],
        additionalProperties: false,
      },
      execute: (args) => {
        const view = typeof args?.["view"] === "string" ? args["view"] : "";
        if (view === "connect") return handlers.openLocalConnect();
        if (
          view === "home" ||
          view === "wiki" ||
          view === "ide" ||
          view === "preview" ||
          view === "agents" ||
          view === "system" ||
          view === "settings"
        ) {
          return handlers.navigate(view);
        }
        return { error: "Unsupported view" };
      },
    },
  ];

  const registered: string[] = [];
  for (const tool of tools) {
    try {
      ctx.registerTool(tool);
      registered.push(tool.name);
    } catch {
      /* Ignore duplicate/unsupported registration in host browser. */
    }
  }

  return () => {
    for (const name of registered) {
      try {
        ctx.unregisterTool?.(name);
      } catch {
        /* Ignore cleanup errors if browser detached modelContext. */
      }
    }
  };
}
