import { z } from "zod";

export type KabiroRouteView =
  "home" | "project" | "ticket" | "system" | "knowledge" | "settings" | "unavailable";

export const unavailableLink =
  "This link is unavailable. You may not have access, or the item was removed.";

const uuidSchema = z.uuid();

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && uuidSchema.safeParse(value).success;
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

export const systemSearchSchema = z.object({
  tab: z.enum(["topology", "releases", "signals"]).optional().catch(undefined),
});

export type SettingsRouteScope = "personal" | "project" | "system";
export type SettingsRouteCategory = "people" | "security" | "monitoring" | "environment" | "limits";

export const settingsSearchSchema = z.object({
  scope: z.enum(["personal", "project", "system"]).optional().catch(undefined),
  category: z
    .enum(["people", "security", "monitoring", "environment", "limits"])
    .optional()
    .catch(undefined),
});
