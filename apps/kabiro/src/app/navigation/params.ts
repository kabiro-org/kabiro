export type KabiroRouteView =
  | "home"
  | "project"
  | "ticket"
  | "system"
  | "knowledge"
  | "ide"
  | "preview"
  | "settings"
  | "trash"
  | "unavailable";

export const unavailableLink =
  "This link is unavailable. You may not have access, or the item was removed.";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function ticketReference(ticketID: string) {
  return `TCK-${ticketID.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
}

const PROJECT_PATH_PATTERN = /^\/projects\/([^/?#]+)/;

export function parseProjectIDFromPath(pathname: string, requireUuid = false): string | undefined {
  const segment = PROJECT_PATH_PATTERN.exec(pathname)?.[1];
  if (!segment) return undefined;
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return undefined;
  }
  return requireUuid ? (isUuid(decoded) ? decoded : undefined) : decoded;
}

const SYSTEM_TABS = new Set(["topology", "releases", "signals"] as const);
type SystemTabParam = "topology" | "releases" | "signals";

export type BesidePane = "board" | "ide" | "preview";
export type BesideSide = "left" | "right";
export type ActiveStagePane = "ide" | "preview";
export type RootSearchParams = {
  beside?: BesidePane | undefined;
  besideSide?: BesideSide | undefined;
  pane?: ActiveStagePane | undefined;
  draft?: string | undefined;
};
const BESIDE_PANES = new Set<BesidePane>(["board", "ide", "preview"]);

const parseBesideValue = (raw: unknown): BesidePane | undefined =>
  typeof raw === "string" && BESIDE_PANES.has(raw as BesidePane) ? (raw as BesidePane) : undefined;
const parseBesideSide = (raw: unknown): BesideSide | undefined =>
  raw === "left" ? "left" : undefined;

export const rootSearchSchema = {
  parse(input: unknown): RootSearchParams {
    const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
    const beside = parseBesideValue(obj?.["beside"]);
    const besideSide = beside ? parseBesideSide(obj?.["besideSide"]) : undefined;
    const rawPane = obj?.["pane"];
    const pane: ActiveStagePane | undefined =
      rawPane === "ide" || rawPane === "preview" ? rawPane : undefined;
    const rawDraft = obj?.["draft"];
    const draft =
      typeof rawDraft === "string" && rawDraft.startsWith("ticket-draft:") ? rawDraft : undefined;
    return {
      ...(beside ? { beside } : {}),
      ...(besideSide ? { besideSide } : {}),
      ...(pane ? { pane } : {}),
      ...(draft ? { draft } : {}),
    };
  },
};

export const systemSearchSchema = {
  parse(input: unknown): { tab?: SystemTabParam | undefined } {
    const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
    const raw = obj?.["tab"];
    return {
      tab:
        typeof raw === "string" && SYSTEM_TABS.has(raw as SystemTabParam)
          ? (raw as SystemTabParam)
          : undefined,
    };
  },
};

export const ideSearchSchema = {
  parse(input: unknown): { workspace?: string | undefined; file?: string | undefined } {
    const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
    const ws = obj?.["workspace"];
    const file = obj?.["file"];
    return {
      workspace: typeof ws === "string" && isUuid(ws) ? ws : undefined,
      file: typeof file === "string" && file.trim() ? file.trim() : undefined,
    };
  },
};

const PREVIEW_CHANNEL_PATTERN = /^app(?:-[a-z0-9-]+)?$/;

export const previewSearchSchema = {
  parse(input: unknown): {
    workspace?: string | undefined;
    channel?: string | undefined;
    label?: string | undefined;
  } {
    const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
    const ws = obj?.["workspace"];
    const ch = obj?.["channel"];
    const lbl = obj?.["label"];
    return {
      workspace: typeof ws === "string" && isUuid(ws) ? ws : undefined,
      channel:
        typeof ch === "string" && PREVIEW_CHANNEL_PATTERN.test(ch.trim()) ? ch.trim() : undefined,
      label: typeof lbl === "string" && lbl.trim() ? lbl.trim().slice(0, 120) : undefined,
    };
  },
};

export function standalonePreviewURL(
  projectID: string,
  target: {
    readonly attemptID?: string | undefined;
    readonly appChannel?: string | undefined;
    readonly label?: string | undefined;
  },
): string | undefined {
  if (!target.attemptID) return undefined;
  const qs = new URLSearchParams({ workspace: target.attemptID });
  if (target.appChannel) qs.set("channel", target.appChannel);
  if (target.label?.trim()) qs.set("label", target.label.trim().slice(0, 120));
  return `/projects/${encodeURIComponent(projectID)}/preview?${qs.toString()}`;
}

export type SettingsRouteScope = "personal" | "project" | "system";
export type SettingsRouteCategory =
  | "environment"
  | "monitoring"
  | "people"
  | "models"
  | "skills"
  | "mcp"
  | "usage"
  | "limits"
  | "security"
  | "repositories";

const SETTINGS_SCOPES = new Set<SettingsRouteScope>(["personal", "project", "system"]);
const SETTINGS_CATEGORIES = new Set<SettingsRouteCategory>([
  "environment",
  "monitoring",
  "people",
  "models",
  "skills",
  "mcp",
  "usage",
  "limits",
  "security",
  "repositories",
]);

export const settingsSearchSchema = {
  parse(input: unknown): {
    scope?: SettingsRouteScope | undefined;
    category?: SettingsRouteCategory | undefined;
  } {
    const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
    const rawScope = obj?.["scope"];
    const rawCategory = obj?.["category"];
    return {
      scope:
        typeof rawScope === "string" && SETTINGS_SCOPES.has(rawScope as SettingsRouteScope)
          ? (rawScope as SettingsRouteScope)
          : undefined,
      category:
        typeof rawCategory === "string" &&
        SETTINGS_CATEGORIES.has(rawCategory as SettingsRouteCategory)
          ? (rawCategory as SettingsRouteCategory)
          : undefined,
    };
  },
};
