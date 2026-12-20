import {
  type LibraryCoverKey,
  libraryCoverURL,
  type MCPDefinition,
  type MCPLibraryEntry,
  type MCPRole,
} from "#domain/skills-and-mcp";
import type { LibraryScope } from "../../agents/skills/library-ui";
import { t } from "../../app/i18n/client";

export type MCPDraft = {
  content: MCPDefinition;
  scope: LibraryScope;
  projectId?: string;
  projectName?: string;
  entry?: MCPLibraryEntry;
};

const REC_DESC = {
  sentry: "settingsOps.mcpRecommendedDescSentry",
  datadog: "settingsOps.mcpRecommendedDescDatadog",
} as const;

const STATE_KEYS = {
  authorizing: "settingsOps.mcpStateAuthorizing",
  ready: "settingsOps.mcpStateReady",
  reconnect: "settingsOps.mcpStateReconnect",
  revoked: "settingsOps.mcpStateRevoked",
} as const;

export const mcpCover = (provider: string, coverKey?: LibraryCoverKey | null) =>
  coverKey
    ? libraryCoverURL(coverKey, "mcp")
    : `/art/mcp/${provider === "sentry" || provider === "datadog" ? provider : "custom"}.webp`;

export const mcpHost = (ep: string | undefined) => (ep ? new URL(ep).host : "");

export const mcpStateLabel = (s: string | undefined) =>
  t(
    s && s in STATE_KEYS
      ? STATE_KEYS[s as keyof typeof STATE_KEYS]
      : "settingsOps.mcpStateDisconnected",
  );

export const mcpRecommendationDescription = (provider: string, fallback: string) =>
  provider in REC_DESC ? t(REC_DESC[provider as keyof typeof REC_DESC]) : fallback;

export const defaultMCPContent = (): MCPDefinition => ({
  name: "",
  description: "",
  endpoint: "",
  provider: "custom",
  authentication: "oauth",
  roles: ["planning", "build"],
});

export const mcpAuthOptions = () => [
  { value: "oauth", label: t("settingsOps.mcpEditorAuthOAuth") },
  { value: "bearer", label: t("settingsOps.mcpReadOnlyTokenLabel") },
  { value: "none", label: t("settingsOps.mcpEditorAuthNone") },
];

export const filterMCPEntries = (
  entries: readonly MCPLibraryEntry[],
  opts: {
    query: string;
    scope: LibraryScope;
    owner: "all" | "system" | "project" | "personal";
    workType: "all" | MCPRole;
  },
) => {
  const q = opts.query.toLowerCase();
  return entries.filter((item) => {
    const { name, description, endpoint, roles } = item.current.content;
    return (
      `${name} ${description} ${endpoint}`.toLowerCase().includes(q) &&
      (opts.scope === "personal" || item.scope !== "personal") &&
      (opts.owner === "all" || item.scope === opts.owner) &&
      (opts.workType === "all" || roles.includes(opts.workType))
    );
  });
};
