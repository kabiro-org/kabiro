import type { LibraryCover } from "#domain/conversation/library-covers";
import type { MCPDefinition, MCPLibraryView, MCPRole } from "#domain/conversation/mcp-library";
import { t } from "../../app/i18n/client";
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

export function localizedMCPRole(role: MCPRole) {
  return role === "planning" ? t("settingsOps.rolePlanning") : t("settingsOps.roleBuild");
}

export function localizedMCPScope(scope: MCPScope) {
  return scope === "personal"
    ? t("settingsOps.scopePersonal")
    : scope === "project"
      ? t("settingsOps.scopeProject")
      : t("settingsOps.scopeKabiro");
}

export function localizedMCPState(state: string | undefined) {
  switch (state ?? "disconnected") {
    case "authorizing":
      return t("settingsOps.mcpStateAuthorizing");
    case "review":
      return t("settingsOps.mcpStateReview");
    case "ready":
      return t("settingsOps.mcpStateReady");
    case "reconnect":
      return t("settingsOps.mcpStateReconnect");
    case "revoked":
      return t("settingsOps.mcpStateRevoked");
    default:
      return t("settingsOps.mcpStateDisconnected");
  }
}
