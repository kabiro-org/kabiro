import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { auditEvent, installationSetting } from "#db/schema";
import { usageRate } from "#domain/conversation/usage";
import { requireSystemManagerIn } from "../access/authority";
import { CommandError } from "../../shared/command-error";
import { lockUsageIn } from "./policy";
import { usageCatalogue } from "./rates";

const RATE_OVERRIDE_PREFIX = "model_rate_override:";

function rateOverrideKey(provider: string, model: string) {
  return `${RATE_OVERRIDE_PREFIX}${encodeURIComponent(provider)}:${encodeURIComponent(model)}`;
}

export const contractRateCommand = z
  .object({
    commandID: z.uuid(),
    version: z.number().int().nonnegative(),
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    tiers: usageRate.shape.tiers.nullable(),
  })
  .strict();

export function createContractRates(database: ReturnType<typeof createDatabase>) {
  async function manager(userID: string) {
    await database.client.begin((transaction) =>
      requireSystemManagerIn(transaction, userID, "Contract prices require System management"),
    );
  }
  return {
    async get(provider: string, model: string, transaction?: DatabaseTransaction) {
      const db = transaction ? drizzleTransaction(transaction) : database.db;
      const [row] = await db
        .select({ payload: installationSetting.payload })
        .from(installationSetting)
        .where(eq(installationSetting.key, rateOverrideKey(provider, model)));
      const rate = row?.payload?.["rate"];
      return rate ? usageRate.parse(rate) : usageCatalogue.get(provider, model);
    },
    async list(userID: string) {
      await manager(userID);
      const rows = await database.db
        .select({ payload: installationSetting.payload })
        .from(installationSetting)
        .where(sql`starts_with(${installationSetting.key}, ${RATE_OVERRIDE_PREFIX})`);
      return rows
        .map((row) => ({
          provider: String(row.payload["provider"] ?? ""),
          model: String(row.payload["model"] ?? ""),
          version: Number(row.payload["version"] ?? 1),
          rate: row.payload["rate"] ? usageRate.parse(row.payload["rate"]) : null,
        }))
        .sort((a, b) =>
          a.provider < b.provider
            ? -1
            : a.provider > b.provider
              ? 1
              : a.model < b.model
                ? -1
                : a.model > b.model
                  ? 1
                  : 0,
        );
    },
    async set(userID: string, raw: unknown) {
      const input = contractRateCommand.parse(raw);
      return database.client.begin(async (transaction) => {
        await requireSystemManagerIn(
          transaction,
          userID,
          "Contract prices require System management",
        );
        await lockUsageIn(transaction);
        const db = drizzleTransaction(transaction);
        const scope = `rate:${input.provider}:${input.model}`;
        const dedupeKey = `usage.policy_command:${input.commandID}`;
        // A canonical schema-parsed input makes JSONB key ordering irrelevant on replay.
        const digest = (value: unknown) =>
          createHash("sha256")
            .update(JSON.stringify(contractRateCommand.parse(value)))
            .digest("hex");
        const [old] = await db
          .select({
            scope: auditEvent.scopeId,
            actorId: auditEvent.actorId,
            input: sql`${auditEvent.payload}->'input'`,
            result: sql`${auditEvent.payload}->'result'`,
          })
          .from(auditEvent)
          .where(eq(auditEvent.dedupeKey, dedupeKey));
        if (old) {
          if (old.actorId !== userID || old.scope !== scope || digest(old.input) !== digest(input))
            throw new CommandError("conflict", "Contract price command changed input");
          return old.result;
        }
        const key = rateOverrideKey(input.provider, input.model);
        const [current] = await db
          .select({ payload: installationSetting.payload })
          .from(installationSetting)
          .where(eq(installationSetting.key, key));
        const currentVersion = current ? Number(current.payload["version"] ?? 0) : 0;
        if (currentVersion !== input.version)
          throw new CommandError("conflict", "Contract prices changed; reload before saving");
        const rate = input.tiers
          ? usageRate.parse({
              provider: input.provider,
              model: input.model,
              source: "contract",
              fetchedAt: new Date().toISOString(),
              tiers: input.tiers,
            })
          : null;
        const result = {
          provider: input.provider,
          model: input.model,
          version: input.version + 1,
          rate,
        };
        await db
          .insert(installationSetting)
          .values({
            key,
            state: "active",
            payload: result,
            updatedBy: userID,
          })
          .onConflictDoUpdate({
            target: [installationSetting.key],
            set: {
              state: "active",
              payload: result,
              updatedBy: userID,
              updatedAt: sql`now()`,
            },
          });
        await db.insert(auditEvent).values({
          id: input.commandID,
          kind: "usage.policy_command",
          scopeType: "execution_policy",
          scopeId: scope,
          actorId: userID,
          dedupeKey,
          payload: {
            commandId: input.commandID,
            scope,
            actorId: userID,
            input,
            result,
          },
        });
        return result;
      });
    },
  };
}
