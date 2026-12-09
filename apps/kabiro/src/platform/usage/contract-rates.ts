import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { auditEvent, installationSetting } from "#db/schema";
import { type UsageRate, usageRate } from "#domain/usage";
import { CommandError } from "../../shared/command-error";
import { requireSystemManagerIn } from "../access/authority";
import { lockUsageIn } from "./policy";

const cost = z.number().finite().nonnegative().max(1_000_000).optional();
const prices = z.object({ input: cost, output: cost, cache_read: cost, cache_write: cost });
const model = z.object({
  cost: prices.extend({ context_over_200k: prices.optional() }).optional(),
});
const provider = z.object({ models: z.record(z.string(), model) });
const catalogue = z.record(z.string(), provider);

export function catalogueRate(
  input: unknown,
  providerID: string,
  modelID: string,
  fetchedAt: string,
): UsageRate | null {
  const parsed = catalogue.safeParse(input);
  if (!parsed.success) return null;
  return parsedRate(parsed.data, providerID, modelID, fetchedAt);
}

function parsedRate(
  input: z.infer<typeof catalogue>,
  providerID: string,
  modelID: string,
  fetchedAt: string,
): UsageRate | null {
  const selected = input[providerID]?.models[modelID]?.cost;
  if (!selected) return null;
  const tier = (value: z.infer<typeof prices>, above: number) => ({
    above,
    input: value.input ?? null,
    output: value.output ?? null,
    cacheRead: value.cache_read ?? null,
    cacheWrite: value.cache_write ?? null,
  });
  return usageRate.parse({
    provider: providerID,
    model: modelID,
    source: "catalogue",
    fetchedAt,
    tiers: [
      tier(selected, 0),
      ...(selected.context_over_200k ? [tier(selected.context_over_200k, 200_000)] : []),
    ],
  });
}

// Shared bounded catalogue refresh, never an inference-time model fallback.
export function createUsageCatalogue(
  fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  let cached: { body: z.infer<typeof catalogue>; fetchedAt: string; expires: number } | undefined;
  let pending: Promise<void> | undefined;
  async function refresh() {
    try {
      const response = await fetcher("https://models.dev/api.json", {
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      });
      if (!response.ok || !response.body) return;
      const limit = 12 * 1024 * 1024;
      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          size += item.value.byteLength;
          if (size > limit) throw new Error("Usage catalogue exceeded its bound");
          parts.push(item.value);
        }
      } finally {
        await reader.cancel();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
      const parsed = catalogue.safeParse(body);
      if (!parsed.success) return;
      cached = {
        body: parsed.data,
        fetchedAt: new Date().toISOString(),
        expires: Date.now() + 86_400_000,
      };
    } catch {
      /* Unavailable price is unknown; never publish a fabricated free rate. */
    }
  }
  let nextAttempt = 0;
  function refreshIfDue() {
    if (pending) return pending;
    if ((cached && cached.expires >= Date.now()) || Date.now() < nextAttempt)
      return Promise.resolve();
    pending = refresh().finally(() => {
      pending = undefined;
      nextAttempt = Date.now() + 300_000;
    });
    return pending;
  }
  return {
    refresh: refreshIfDue,
    get(providerID: string, modelID: string) {
      void refreshIfDue();
      return cached && cached.expires >= Date.now()
        ? parsedRate(cached.body, providerID, modelID, cached.fetchedAt)
        : null;
    },
  };
}
export const usageCatalogue = createUsageCatalogue();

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
