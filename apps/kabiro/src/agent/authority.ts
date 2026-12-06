import { eq } from "drizzle-orm";
import type { DatabaseTransaction } from "#db/client";
import { agentTurn } from "#db/schema";
import { validateTurnExecutionIn } from "./turn-store-lease";
import { type Database, toTurnRecord } from "./turn-store-types";

export function createAgentTurnAuthority(database: Database) {
  function validateExecutionIn(
    sql: DatabaseTransaction,
    id: string,
    ownerToken: string,
    forward?: (sql: DatabaseTransaction) => Promise<void>,
  ) {
    return validateTurnExecutionIn(database, sql, id, ownerToken, forward);
  }

  return {
    async get(id: string) {
      const rows = await database.db.select().from(agentTurn).where(eq(agentTurn.id, id));
      return rows[0] ? toTurnRecord(rows[0]) : null;
    },

    validateExecutionIn,

    validateExecution(
      id: string,
      ownerToken: string,
      forward?: (sql: DatabaseTransaction) => Promise<void>,
    ) {
      return database.client.begin((sql) => validateExecutionIn(sql, id, ownerToken, forward));
    },
  };
}
