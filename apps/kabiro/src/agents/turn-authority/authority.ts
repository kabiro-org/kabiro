import { createHash, timingSafeEqual } from "node:crypto";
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

export function deterministicUuidV5(seed: string): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function timingSafeEqualString(candidate: string | null, expected: string): boolean {
  if (candidate === null) return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function validateTurnExecutionIn(
  _database: Database,
  sql: DatabaseTransaction,
  id: string,
  ownerToken: string,
  forward?: (sql: DatabaseTransaction) => Promise<void>,
) {
  const lockedChangeID = await lockTurnChangeIn(sql, id);
  const db = drizzleTransaction(sql);
  const liveLease = turnLeasePredicate(id, LIVE_TURN_STATES, { kind: "live", ownerToken });
  const [row] = await db.select().from(agentTurn).where(liveLease).for("update");
  if (!row || !(await currentAuthorityIn(sql, toTurnRecord(row), lockedChangeID))) return false;
  await forward?.(sql);
  return true;
}

export function startLeaseRenewal(options: {
  renew: () => Promise<unknown>;
  intervalMS?: number;
  shouldSkip?: () => boolean;
  onError?: (cause: unknown) => void;
  unref?: boolean;
}): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (options.shouldSkip?.() || pending) return;
    pending = Promise.resolve()
      .then(() => options.renew())
      .then(
        () => {},
        (cause) => {
          options.onError?.(cause);
        },
      )
      .finally(() => {
        pending = undefined;
      });
  }, options.intervalMS ?? 10_000);
  if (options.unref) timer.unref?.();
  return async () => {
    clearInterval(timer);
    await pending;
  };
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
