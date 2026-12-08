import { eq } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn } from "#db/schema";
import { currentAuthorityIn, lockTurnChangeIn } from "./turn-store-coding";
import {
  type Database,
  LIVE_TURN_STATES,
  toTurnRecord,
  turnLeasePredicate,
} from "./turn-store-types";

export async function validateTurnExecutionIn(
  database: Database,
  sql: DatabaseTransaction,
  id: string,
  ownerToken: string,
  forward?: (sql: DatabaseTransaction) => Promise<void>,
) {
  await lockTurnChangeIn(sql, id);
  const db = drizzleTransaction(sql);
  const liveLease = turnLeasePredicate(id, LIVE_TURN_STATES, { kind: "live", ownerToken });
  const rows = await db.select().from(agentTurn).where(liveLease).for("update");
  if (!rows[0] || !(await currentAuthorityIn(database, sql, toTurnRecord(rows[0])))) return false;
  // Authority locks can outlast the lease. Recheck after the last lock wait.
  const live = await db.select({ id: agentTurn.id }).from(agentTurn).where(liveLease);
  if (!live[0]) return false;
  await forward?.(sql);
  return true;
}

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
