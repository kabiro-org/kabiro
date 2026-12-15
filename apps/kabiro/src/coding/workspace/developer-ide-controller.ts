import { and, eq, exists, isNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { authUser, projectMembership } from "#db/schema";
import type { DeveloperIDEState } from "#domain/workspace";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

type Database = ReturnType<typeof createDatabase>;

export interface DeveloperIDEView {
  readonly serviceID: string;
  readonly state: DeveloperIDEState;
  readonly endpoint?: string;
  readonly failure: string | null;
}

function resolveDeveloperIDEOrigin(configuredURL?: string): string {
  const raw = (configuredURL ?? process.env["KABIRO_DEVELOPER_IDE_URL"])?.trim();
  if (!raw) throw new CommandError("unavailable", "Developer IDE service is not configured");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CommandError("unavailable", "Developer IDE service URL is invalid");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new CommandError("unavailable", "Developer IDE service URL is invalid");
  }
  return parsed.origin;
}

const sharedView = (endpoint: string): DeveloperIDEView => ({
  serviceID: "shared-developer-ide",
  state: "ready",
  endpoint,
  failure: null,
});

export function createDeveloperIDEController(database: Database, configuredURL?: string) {
  async function connection(userID: string): Promise<string> {
    const [access] = await database.db
      .select({
        administratorSince: authUser.administratorSince,
        isDeveloper: exists(
          database.db
            .select({ userID: projectMembership.userId })
            .from(projectMembership)
            .where(
              and(eq(projectMembership.userId, userID), eq(projectMembership.role, "developer")),
            ),
        ),
      })
      .from(authUser)
      .where(
        and(
          eq(authUser.id, userID),
          isNull(authUser.disabledAt),
          isNull(authUser.directoryDisabledAt),
        ),
      );
    if (!access) throw new CommandError("forbidden", "Account access is disabled");
    if (!access.administratorSince && !access.isDeveloper)
      throw new CommandError("forbidden", "Developer access required");
    return resolveDeveloperIDEOrigin(configuredURL);
  }

  return {
    async ensure(projectID: string, userID: string): Promise<DeveloperIDEView> {
      const endpoint = resolveDeveloperIDEOrigin(configuredURL);
      await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));
      return sharedView(endpoint);
    },
    async get(userID: string): Promise<DeveloperIDEView> {
      return sharedView(await connection(userID));
    },
    connection,
  };
}
