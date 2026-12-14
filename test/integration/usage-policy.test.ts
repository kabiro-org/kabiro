import { describe, expect, test } from "bun:test";
import { defaultExecutionPolicy } from "#domain/usage";
import { assertSpendingBudgetIn, spendingBudgetIn } from "../../apps/kabiro/src/platform/usage/api";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import { createUsageService } from "../../apps/kabiro/src/platform/usage/service";
import {
  seedMember,
  seedProjectGraph,
  seedUser,
  type TestDb,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";

const unitRate = () => ({
  provider: "openai",
  model: "gpt-test",
  source: "catalogue" as const,
  fetchedAt: new Date().toISOString(),
  tiers: [{ above: 0, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }],
});

const withDb = <T>(run: (database: TestDb) => Promise<T>) => withTestDb(run, { endTimeout: 2 });

describe("2-scope usage policy and journal integration", () => {
  test("installation and project spending caps enforce budgets and summarize usage by model", () =>
    withDb(async (database) => {
      const adminID = uid();
      const devID = uid();
      await seedUser(database.client, {
        id: adminID,
        name: "Admin",
        email: "admin@usage.test",
        admin: true,
      });
      await seedUser(database.client, { id: devID, name: "Dev", email: "dev@usage.test" });
      const { projectId: projectID } = await seedProjectGraph(database.client, {
        existingUserId: adminID,
      });
      await seedMember(database.client, projectID, devID, { role: "developer" });

      const policy = createUsagePolicy(database);
      const journal = createUsageJournal(database);

      const instView = await policy.set(adminID, null, {
        commandID: uid(),
        version: 0,
        policy: { ...defaultExecutionPolicy(), spendingUSD: 10 },
        timezone: "UTC",
      });
      expect(instView.version).toBe(1);
      expect(instView.kabiro.spendingUSD).toBe(10);

      await expect(
        policy.set(adminID, projectID, {
          commandID: uid(),
          version: 0,
          policy: { ...defaultExecutionPolicy(), spendingUSD: 25 },
        }),
      ).rejects.toThrow("tighten");

      const projView = await policy.set(adminID, projectID, {
        commandID: uid(),
        version: 0,
        policy: { ...defaultExecutionPolicy(), spendingUSD: 2 },
      });
      expect(projView.effective.spendingUSD).toBe(2);

      const opID = `turn:${uid()}`;
      await journal.begin({
        id: opID,
        projectID,
        userID: devID,
        purpose: "coding",
        engine: "opencode",
        provider: "openai",
        model: "gpt-test",
        rate: unitRate(),
      });
      await journal.record(opID, {
        eventID: "step:1",
        source: "step",
        outcome: "completed",
        counters: { input: 2_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        occurredAt: new Date().toISOString(),
      });
      await journal.record(opID, {
        eventID: "step:1",
        source: "step",
        outcome: "completed",
        counters: { input: 2_000_000, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        occurredAt: new Date().toISOString(),
      });
      await journal.settle(opID, "completed");

      const budget = await spendingBudgetIn(database.client, {
        projectID,
        userID: devID,
        purpose: "coding",
      });
      expect(budget.allowed).toBe(false);
      expect(budget.blockingKind).toBe("project");
      expect(budget.scopes.map((s) => s.kind)).toEqual(["installation", "project"]);

      await expect(
        assertSpendingBudgetIn(database, database.client, {
          projectID,
          userID: devID,
          purpose: "coding",
        }),
      ).rejects.toThrow("Project's monthly spending cap is used");

      await expect(
        assertSpendingBudgetIn(database, database.client, {
          projectID,
          userID: devID,
          purpose: "probe",
        }),
      ).resolves.toMatchObject({ allowed: true });

      const summaryView = await policy.get(adminID, projectID);
      expect(summaryView.summary).toHaveLength(1);
      expect(summaryView.summary[0]).toMatchObject({
        provider: "openai",
        model: "gpt-test",
        purpose: "coding",
        steps: 1,
        input: "2000000",
        knownNanoUSD: "2000000000",
      });

      const service = createUsageService(database);
      const status = await service.status(adminID, projectID);
      expect(status.installationBlocked).toBe(false);
    }));

  test("calendar month boundary excludes prior-month usage and timezone locks once usage exists", () =>
    withDb(async (database) => {
      const adminID = uid();
      await seedUser(database.client, {
        id: adminID,
        name: "Admin",
        email: "tz@usage.test",
        admin: true,
      });
      const { projectId: projectID } = await seedProjectGraph(database.client, {
        existingUserId: adminID,
      });
      const policy = createUsagePolicy(database);

      await policy.set(adminID, null, {
        commandID: uid(),
        version: 0,
        policy: { ...defaultExecutionPolicy(), spendingUSD: 1 },
        timezone: "Europe/Berlin",
      });

      await database.client`
        INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,known_nano_usd,created_at,settled_at,outcome)
        VALUES('owned:expired',${projectID},${adminID},'coding','opencode','openai','gpt-test',5000000000,
          date_trunc('month',now() AT TIME ZONE 'Europe/Berlin') AT TIME ZONE 'Europe/Berlin' - interval '1 second',now(),'completed')`;

      const budget = await spendingBudgetIn(database.client, { projectID, purpose: "coding" });
      expect(budget.allowed).toBe(true);
      expect(budget.scopes.every((s) => s.knownNanoUSD === "0")).toBe(true);

      await expect(
        policy.set(adminID, null, {
          commandID: uid(),
          version: 1,
          policy: { ...defaultExecutionPolicy(), spendingUSD: 1 },
          timezone: "UTC",
        }),
      ).rejects.toThrow("timezone is fixed");
    }));
});
