import { describe, expect, test } from "bun:test";
import { drizzleTransaction } from "#db/client";
import { defaultExecutionPolicy } from "#domain/usage";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createContractRates } from "../../apps/kabiro/src/platform/usage/contract-rates";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { codingBudgetIn, createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import { createUsageService } from "../../apps/kabiro/src/platform/usage/service";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const unitRate = () => ({
  provider: "owned",
  model: "exact",
  source: "contract" as const,
  fetchedAt: new Date().toISOString(),
  tiers: [{ above: 0, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }],
});

async function withDb<T>(
  run: (database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>) => Promise<T>,
) {
  const host = await kabiroProcess();
  const database = host.connect();
  try {
    return await run(database);
  } finally {
    await database.client.end();
    await host.dispose();
  }
}

test("calendar reset excludes expired unknowns and concurrent threshold requests admit no new Coding", async () => {
  await withDb(async (database) => {
    const first = await fixture(undefined, undefined, database);
    const second = await fixture(undefined, undefined, database);
    await database.client`INSERT INTO kabiro.installation_setting(key,state,payload,updated_by)
      VALUES('execution_policy','ready',${JSON.stringify({ version: 1, policy: { ...defaultExecutionPolicy(), codingUSD: 1 }, timezone: "Europe/Berlin", updatedBy: first.userID, updatedAt: new Date().toISOString() })}::jsonb,${first.userID})`;
    await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
      VALUES('owned:expired',${first.projectID},${first.userID},'coding','opencode','owned','exact',
        date_trunc('month',now() AT TIME ZONE 'Europe/Berlin') AT TIME ZONE 'Europe/Berlin'-interval '1 second',now(),'unknown')`;
    const read = () => database.client.begin((sql) => codingBudgetIn(sql, first.projectID, false));
    const reset = await read();
    expect(reset.allowed).toBe(true);
    expect(reset.scopes.every((s) => s.knownNanoUSD === "0" && !s.incomplete)).toBe(true);
    const [period] = await database.client<{ reset: Date }[]>`
      SELECT (date_trunc('month',now() AT TIME ZONE 'Europe/Berlin')+interval '1 month') AT TIME ZONE 'Europe/Berlin' AS reset`;
    expect(reset.scopes[0]?.reset).toBe(period && new Date(period.reset).toISOString());

    const journal = createUsageJournal(database);
    await journal.begin({
      id: "owned:current",
      projectID: first.projectID,
      userID: first.userID,
      purpose: "coding",
      engine: "opencode",
      provider: "owned",
      model: "exact",
      rate: unitRate(),
    });
    await journal.record("owned:current", {
      eventID: "step:1",
      source: "step",
      outcome: "completed",
      counters: { input: 1000000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      occurredAt: new Date().toISOString(),
    });
    const requests = await Promise.allSettled(
      [first, second].map((work) =>
        createChangeAdmission(database, "owned-model").admit(work.changeID, work.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text: "Must not start at the shared threshold",
        }),
      ),
    );
    expect(requests.every((r) => r.status === "rejected" && r.reason?.code === "conflict")).toBe(
      true,
    );
    expect(await database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
    expect(
      (await database.client.begin((sql) => codingBudgetIn(sql, second.projectID, true))).reason,
    ).toBe("coding-budget-used");
    await journal.begin({
      id: "owned:unknown",
      projectID: first.projectID,
      userID: first.userID,
      purpose: "coding",
      engine: "opencode",
      provider: "owned",
      model: "missing",
      rate: null,
    });
    await journal.settle("owned:unknown", "unknown");
    expect((await read()).reason).toBe("coding-budget-used");
    await database.client`UPDATE kabiro.installation_setting SET payload=jsonb_set(payload,'{policy}',${JSON.stringify(defaultExecutionPolicy())}::jsonb) WHERE key='execution_policy'`;
    const updated = await read();
    expect(updated.allowed).toBe(true);
    expect(updated.reason).toBeNull();
    expect(updated.scopes[0]?.incomplete).toBe(true);
  });
}, 60000);

test("policy commands serialize versions, replay exact intent and enforce Project tightening and budgets", async () => {
  await withDb(async (database) => {
    const manager = uid(),
      member = uid(),
      outsider = uid(),
      project = uid();
    const policy = createUsagePolicy(database),
      journal = createUsageJournal(database);
    await database.client.begin(async (sql) => {
      for (const user of [manager, member, outsider])
        await sql`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${user},'Owned usage',${`${user}@kabiro.local`},true)`;
      await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
      await sql`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${project},${`owned-usage-${project.slice(0, 8)}`},'Owned usage','https://example.invalid/owned.git','main','.kabiro/actor-template.json',${manager})`;
      await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${project},${member},'product-contributor',false,${manager})`;
    });
    expect((await policy.get(member, project)).effective.codingUSD).toBeNull();
    await expect(policy.get(member, null)).rejects.toMatchObject({ code: "forbidden" });
    await expect(policy.get(outsider, project)).rejects.toMatchObject({ code: "not-found" });
    const command = {
      commandID: uid(),
      version: 0,
      policy: { ...defaultExecutionPolicy(), codingUSD: 1 },
      timezone: "Europe/Berlin",
    };
    await policy.set(manager, null, command);
    await expect(policy.set(manager, null, command)).rejects.toMatchObject({ code: "conflict" });
    await expect(
      policy.set(manager, null, { ...command, policy: { ...command.policy, codingUSD: 2 } }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    const concurrent = await Promise.allSettled(
      [1, 2].map(() => policy.set(manager, null, { ...command, commandID: uid(), version: 1 })),
    );
    expect(concurrent.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    await expect(
      policy.set(member, project, { ...command, commandID: uid(), timezone: undefined }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      policy.set(manager, project, {
        commandID: uid(),
        version: 0,
        policy: { ...command.policy, codingUSD: 2 },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await policy.set(manager, project, {
      commandID: uid(),
      version: 0,
      policy: { ...command.policy, codingUSD: 0.5 },
    });

    const read = (continuation = false) =>
      database.client.begin((sql) => codingBudgetIn(sql, project, continuation));
    expect((await read()).allowed).toBe(true);
    await journal.begin({
      id: "owned:coding",
      projectID: project,
      userID: member,
      purpose: "coding",
      engine: "opencode",
      provider: "owned",
      model: "exact",
      rate: unitRate(),
    });
    await journal.record("owned:coding", {
      eventID: "step:1",
      source: "step",
      outcome: "completed",
      counters: { input: 500000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      occurredAt: new Date().toISOString(),
    });
    expect((await read()).reason).toBe("coding-budget-used");
    expect((await read(true)).reason).toBe("coding-budget-used");

    await journal.begin({
      id: "owned:research",
      projectID: project,
      userID: member,
      purpose: "research",
      engine: "mastra",
      provider: "owned",
      model: "exact",
      rate: null,
    });
    await journal.record("owned:research", {
      eventID: "unknown",
      source: "unobserved",
      outcome: "unknown",
      counters: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null },
      occurredAt: new Date().toISOString(),
    });
    expect((await read(true)).reason).toBe("coding-budget-used");
    expect((await read()).timezone).toBe("Europe/Berlin");
    expect((await policy.get(member, project)).scopes.map((s) => s.scope)).toEqual([project]);
    expect((await policy.get(manager, null)).scopes.map((s) => s.scope)).toEqual([null]);
    expect(
      (await createUsageService(database).get(member, project)).scopes.map((s) => s.scope),
    ).toEqual([project]);

    const rates = createContractRates(database);
    const rateCommand = {
      commandID: uid(),
      version: 0,
      provider: "owned",
      model: "exact",
      tiers: [{ above: 0, input: 3, output: 4, cacheRead: 0, cacheWrite: 0 }],
    };
    await expect(rates.set(member, rateCommand)).rejects.toMatchObject({ code: "forbidden" });
    await rates.set(manager, rateCommand);
    await expect(rates.set(manager, rateCommand)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Contract prices changed"),
    });
    expect((await rates.get("owned", "exact"))?.tiers[0]?.input).toBe(3);
    await rates.set(manager, {
      ...rateCommand,
      commandID: uid(),
      version: 1,
      tiers: [{ ...fixtureValue(rateCommand.tiers[0], "tier"), input: 9 }],
    });
    expect((await rates.get("owned", "exact"))?.tiers[0]?.input).toBe(9);
    const [historical] = await database.client<
      Array<{ rate: { tiers: Array<{ input: number }> } }>
    >`SELECT rate FROM kabiro.usage_operation WHERE id='owned:coding'`;
    expect(historical?.rate.tiers[0]?.input).toBe(1);

    const otherProject = uid();
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${otherProject},${`owned-private-${otherProject.slice(0, 8)}`},'Other Project','https://example.invalid/private.git','main','.kabiro/actor-template.json',${manager})`;
    for (const [id, projectID, userID, model] of [
      ["owned:manager-detail", project, manager, "other-member-model"],
      ["owned:private-detail", otherProject, manager, "other-project-model"],
    ] as const) {
      await journal.begin({
        id,
        projectID,
        userID,
        purpose: "research",
        engine: "mastra",
        provider: "owned",
        model,
        rate: null,
      });
      await journal.record(id, {
        eventID: "step",
        source: "step",
        outcome: "completed",
        counters: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        occurredAt: new Date().toISOString(),
      });
    }
    const ownView = await policy.get(member, project);
    expect(ownView.detailScope).toBe("own");
    expect(ownView.summary.map((r) => r.model)).not.toContain("other-member-model");
    expect(ownView.summary.map((r) => r.model)).not.toContain("other-project-model");
    await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${project} AND user_id=${member}`;
    const projectView = await policy.get(member, project);
    expect(projectView.summary.map((r) => r.model)).toContain("other-member-model");
    expect(projectView.summary.map((r) => r.model)).not.toContain("other-project-model");
    expect(projectView.detailScope).toBe("project");
    expect((await policy.get(manager, null)).summary.map((r) => r.model)).toContain(
      "other-project-model",
    );
    await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${project} AND user_id=${member}`;
    await expect(policy.get(member, project)).rejects.toMatchObject({ code: "not-found" });
  });
}, 60000);

describe("usage journal", () => {
  test("usage journal serializes replay, freezes attribution/rates and retains twelve calendar months", async () => {
    const owned = await kabiroProcess();
    const database = owned.connect();
    const journal = createUsageJournal(database);
    const operation = {
      id: "owned:usage",
      projectID: null,
      userID: null,
      purpose: "probe" as const,
      engine: "mastra" as const,
      provider: "owned",
      model: "exact",
      rate: {
        provider: "owned",
        model: "exact",
        source: "contract" as const,
        fetchedAt: "2026-10-11T00:00:00.000Z",
        tiers: [{ above: 0, input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
      },
    };
    const observation = {
      eventID: "step:1",
      source: "step" as const,
      outcome: "completed" as const,
      counters: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, reasoning: 40 },
      occurredAt: "2026-10-11T12:00:00.000Z",
    };
    try {
      await expect(
        database.client.begin(async (transaction) => {
          const nested = createUsageJournal({
            ...database,
            client: transaction,
            db: drizzleTransaction(transaction),
          });
          await nested.begin({ ...operation, id: "owned:rolled-back" });
          await nested.record("owned:rolled-back", observation);
          expect(
            await transaction`SELECT e.key AS event_id FROM kabiro.usage_operation op, jsonb_each(op.entries) e WHERE op.id='owned:rolled-back'`,
          ).toHaveLength(1);
          throw new Error("Owned usage rollback");
        }),
      ).rejects.toThrow("Owned usage rollback");
      expect(
        await database.client`SELECT id FROM kabiro.usage_operation WHERE id='owned:rolled-back'`,
      ).toHaveLength(0);
      await journal.begin(operation);
      await Promise.all(
        Array.from({ length: 8 }, () =>
          journal.record(operation.id, observation, { sessionID: "session", sequence: 10 }),
        ),
      );
      const [total] =
        await database.client`SELECT count(*)::integer AS count,sum((e.value->>'nanoUsd')::bigint)::text AS cost FROM kabiro.usage_operation op, jsonb_each(op.entries) e`;
      expect(total).toEqual({ count: 1, cost: "729000" });
      expect(await journal.cursor(operation.id, "session")).toBe(10);
      await journal.record(operation.id, observation, { sessionID: "session", sequence: 2 });
      expect(await journal.cursor(operation.id, "session")).toBe(10);
      await expect(
        journal.record(operation.id, {
          ...observation,
          counters: { ...observation.counters, input: 1 },
        }),
      ).rejects.toThrow("changed observation");
      await expect(journal.begin({ ...operation, purpose: "coding" })).rejects.toThrow(
        "changed attribution",
      );
      await journal.begin({
        ...operation,
        rate: {
          ...operation.rate,
          tiers: [
            { ...fixtureValue(operation.rate.tiers[0], "operation.rate.tiers[0]"), input: 99 },
          ],
        },
      });
      await journal.record(operation.id, { ...observation, eventID: "step:2" });
      const [second] = await database.client<
        Array<{ cost: string }>
      >`SELECT e.value->>'nanoUsd' AS cost FROM kabiro.usage_operation op, jsonb_each(op.entries) e WHERE e.key='step:2'`;
      expect(second?.cost).toBe("729000");
      await journal.record(operation.id, {
        ...observation,
        eventID: "step:precise",
        occurredAt: "2026-10-11T12:00:00.123456Z",
      });
      const [precise] = await database.client<{ micros: string }[]>`
        SELECT to_char((e.value->>'occurredAt')::timestamptz AT TIME ZONE 'UTC','US') AS micros
        FROM kabiro.usage_operation op, jsonb_each(op.entries) e WHERE op.id=${operation.id} AND e.key='step:precise'`;
      expect(precise?.micros).toBe("123456");
      await journal.advance(operation.id, "session", 1);
      expect(await journal.cursor(operation.id, "session")).toBe(10);
      await journal.settle(operation.id, "completed");
      await journal.settle(operation.id, "failed");
      const [created] = await database.client<{ created_at: Date }[]>`
        SELECT created_at FROM kabiro.usage_operation WHERE id=${operation.id}`;
      const anniversary = new Date(fixtureValue(created, "created").created_at);
      anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 1);
      const pruneBefore = new Date(anniversary.getTime() - 1);
      const pruneAfter = new Date(anniversary.getTime() + 1000);
      expect(await journal.prune(pruneBefore)).toHaveLength(0);
      expect(await journal.prune(pruneAfter)).toHaveLength(1);
      expect(await journal.cursor(operation.id, "session")).toBe(0);
      await journal.begin({ ...operation, id: "owned:long-lived" });
      await journal.record("owned:long-lived", observation);
      const recent = new Date(pruneAfter);
      recent.setUTCMonth(recent.getUTCMonth() - 1);
      await journal.record("owned:long-lived", {
        ...observation,
        eventID: "recent",
        occurredAt: recent.toISOString(),
      });
      await journal.settle("owned:long-lived", "completed");
      expect(await journal.prune(pruneAfter)).toHaveLength(0);
      expect([
        ...(await database.client`SELECT e.key AS event_id FROM kabiro.usage_operation op, jsonb_each(op.entries) e WHERE op.id='owned:long-lived'`),
      ]).toEqual([{ event_id: "recent" }]);
      await journal.abandon("owned:long-lived");
      await expect(journal.record("unadmitted", observation)).rejects.toThrow(
        "admitted before observation",
      );
      expect(
        JSON.stringify(await database.client`SELECT entries FROM kabiro.usage_operation`),
      ).not.toContain("prompt");
    } finally {
      await database.client.end({ timeout: 2 });
      await owned.dispose();
    }
  }, 60_000);
});
