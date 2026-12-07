import type { LibraryCover } from "#domain/conversation/library-covers";
import type { MCPDefinition, MCPLibraryView } from "#domain/conversation/mcp-library";
import { libraryCoverURL } from "../library-covers/catalog";

export type MCPScope = "personal" | "project" | "system";
export type MCPEntry = MCPLibraryView["entries"][number];
export type MCPDraft = {
  content: MCPDefinition;
  scope: MCPScope;
  projectId?: string;
  projectName?: string;
  entry?: MCPEntry;
};
export type MCPMonitoringSetup = {
  id: string;
  projectId: string;
  projectName: string;
};

export const cover = (provider: string, selected?: LibraryCover | null) =>
  selected
    ? libraryCoverURL(selected.key, "mcp")
    : `/art/mcp/${provider === "sentry" || provider === "datadog" ? provider : "custom"}.webp`;

export const endpointHost = (endpoint: string | undefined) =>
  endpoint ? new URL(endpoint).host : "";
