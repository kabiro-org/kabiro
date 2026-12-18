import { z } from "zod";

export type KabiroLocation =
  | { view: "home" }
  | { view: "project"; projectID: string }
  | { view: "ticket"; projectID: string; ticketID: string }
  | { view: "agents"; projectID: string }
  | { view: "system"; projectID: string }
  | { view: "knowledge"; projectID: string; pageID?: string }
  | { view: "inbox" }
  | { view: "settings"; projectID?: string }
  | { view: "unavailable" };

export type KabiroDestination = Exclude<KabiroLocation, { view: "unavailable" }>;
export type KabiroRouteView = KabiroLocation["view"];

export type KabiroRouteMatch = {
  routeId: string;
  params: Record<string, unknown>;
  staticData?: { view?: KabiroRouteView } | undefined;
  status?: string | undefined;
  globalNotFound?: boolean | undefined;
};

const uuidSchema = z.uuid();

function parseUuid(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = uuidSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function kabiroLocationKey(loc: KabiroLocation): string {
  switch (loc.view) {
    case "home":
    case "inbox":
    case "unavailable":
      return loc.view;
    case "project":
    case "agents":
    case "system":
      return `${loc.view}:${loc.projectID}`;
    case "settings":
      return `${loc.view}:${loc.projectID ?? ""}`;
    case "ticket":
      return `${loc.view}:${loc.projectID}:${loc.ticketID}`;
    case "knowledge":
      return `${loc.view}:${loc.projectID}:${loc.pageID ?? ""}`;
  }
}

export function sameKabiroLocation(a: KabiroLocation, b: KabiroLocation): boolean {
  if (a.view !== b.view) return false;
  switch (a.view) {
    case "home":
    case "inbox":
    case "unavailable":
      return true;
    case "project":
    case "agents":
    case "system":
      return a.projectID === (b as typeof a).projectID;
    case "settings":
      return a.projectID === (b as typeof a).projectID;
    case "ticket": {
      const other = b as typeof a;
      return a.projectID === other.projectID && a.ticketID === other.ticketID;
    }
    case "knowledge": {
      const other = b as typeof a;
      return a.projectID === other.projectID && a.pageID === other.pageID;
    }
  }
}

function resolveProjectLocation(
  view: "project" | "agents" | "system" | "ticket" | "knowledge" | "settings",
  params: Record<string, unknown>,
): KabiroLocation {
  if (view === "settings" && !("projectId" in params)) return { view: "settings" };
  const projectID = parseUuid(params["projectId"]);
  if (!projectID) return { view: "unavailable" };
  if (view === "ticket") {
    const ticketID = parseUuid(params["ticketId"]);
    return ticketID ? { view: "ticket", projectID, ticketID } : { view: "unavailable" };
  }
  if (view === "knowledge") {
    if (!("pageId" in params)) return { view: "knowledge", projectID };
    const pageID = parseUuid(params["pageId"]);
    return pageID ? { view: "knowledge", projectID, pageID } : { view: "unavailable" };
  }
  return { view, projectID };
}

export function kabiroLocationFromMatches(
  matches: readonly KabiroRouteMatch[],
  pathname?: string,
): KabiroLocation {
  if (pathname !== undefined && (!pathname.startsWith("/") || pathname.includes("//"))) {
    return { view: "unavailable" };
  }
  const leaf = matches.at(-1);
  if (!leaf || leaf.routeId === "__root__" || leaf.status === "notFound" || leaf.globalNotFound) {
    return { view: "unavailable" };
  }
  const view = leaf.staticData?.view;
  if (view === "home" || view === "inbox") return { view };
  if (!view || view === "unavailable") return { view: "unavailable" };
  return resolveProjectLocation(view, leaf.params);
}

export function kabiroRouteTarget(destination: KabiroDestination) {
  switch (destination.view) {
    case "home":
      return { to: "/" as const };
    case "inbox":
      return { to: "/inbox" as const };
    case "project":
      return {
        to: "/projects/$projectId" as const,
        params: { projectId: destination.projectID },
      };
    case "ticket":
      return {
        to: "/projects/$projectId/tickets/$ticketId" as const,
        params: { projectId: destination.projectID, ticketId: destination.ticketID },
      };
    case "agents":
      return {
        to: "/projects/$projectId/agents" as const,
        params: { projectId: destination.projectID },
      };
    case "system":
      return {
        to: "/projects/$projectId/system" as const,
        params: { projectId: destination.projectID },
      };
    case "knowledge":
      return destination.pageID
        ? {
            to: "/projects/$projectId/wiki/$pageId" as const,
            params: { projectId: destination.projectID, pageId: destination.pageID },
          }
        : {
            to: "/projects/$projectId/wiki" as const,
            params: { projectId: destination.projectID },
          };
    case "settings":
      return destination.projectID
        ? {
            to: "/projects/$projectId/settings" as const,
            params: { projectId: destination.projectID },
          }
        : { to: "/settings" as const };
  }
}
