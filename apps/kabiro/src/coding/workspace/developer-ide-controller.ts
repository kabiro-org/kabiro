import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { accountAccess, projectMembership } from "#db/schema";
import type { DeveloperIDEState } from "#domain/workspace";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

type Database = ReturnType<typeof createDatabase>;
type IDEQuery = Database["client"] | DatabaseTransaction;

export interface DeveloperIDEView {
  readonly serviceID: string;
  readonly epoch: number;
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

async function developerAuthority(sql: IDEQuery, userID: string) {
  const db = drizzleTransaction(sql);
  const [access] = await db
    .select({ userID: accountAccess.userId })
    .from(accountAccess)
    .where(
      and(
        eq(accountAccess.userId, userID),
        isNull(accountAccess.disabledAt),
        isNull(accountAccess.directoryDisabledAt),
      ),
    );
  if (!access) throw new CommandError("forbidden", "Account access is disabled");
  const administrators = await db
    .select({ userID: accountAccess.userId })
    .from(accountAccess)
    .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)));
  if (administrators.length) return;
  const memberships = await db
    .select({ userID: projectMembership.userId })
    .from(projectMembership)
    .where(and(eq(projectMembership.userId, userID), eq(projectMembership.role, "developer")));
  if (!memberships.length) throw new CommandError("forbidden", "Developer access required");
}

const sharedView = (endpoint: string): DeveloperIDEView => ({
  serviceID: "shared-developer-ide",
  epoch: 1,
  state: "ready",
  endpoint,
  failure: null,
});

export function createDeveloperIDEController(database: Database, configuredURL?: string) {
  return {
    async ensure(projectID: string, userID: string): Promise<DeveloperIDEView> {
      const endpoint = resolveDeveloperIDEOrigin(configuredURL);
      await database.client.begin((sql) => projectDevelopmentAuthorityIn(sql, userID, projectID));
      return sharedView(endpoint);
    },
    async get(userID: string): Promise<DeveloperIDEView> {
      await developerAuthority(database.client, userID);
      return sharedView(resolveDeveloperIDEOrigin(configuredURL));
    },
    async connection(userID: string, epoch: number): Promise<string> {
      await developerAuthority(database.client, userID);
      if (epoch !== 1) throw new CommandError("unavailable", "Editor connection has expired");
      return resolveDeveloperIDEOrigin(configuredURL);
    },
    async stop(_userID: string): Promise<void> {},
  };
}
