import { and, eq, or, sql as query } from "drizzle-orm";
import type { Sql, TransactionSql } from "postgres";
import { drizzleTransaction } from "#db/client";
import { project } from "#db/schema";
import { CommandError } from "../../shared/command-error";

export async function requireSetupReady(sql: Sql | TransactionSql, projectID: string) {
  const [blocked] = await drizzleTransaction(sql)
    .select({ id: project.id })
    .from(project)
    .where(
      and(
        eq(project.id, projectID),
        or(
          query`(${project.setupState}->'repositoryIntent'->>'kind') = 'import'`,
          query`(${project.setupReadiness}->'configuration') IS NOT NULL`,
        ),
        query`(${project.setupReadiness}->'configuration'->>'state') IS DISTINCT FROM 'ready'`,
      ),
    );
  if (blocked)
    throw new CommandError(
      "unavailable",
      "Confirm this Project's configuration before starting its environment. Planning is available.",
    );
}
