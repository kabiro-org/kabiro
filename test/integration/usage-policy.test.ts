import { describe, expect, test } from "bun:test";
import { defaultExecutionPolicy } from "#domain/usage";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import {
  seedMember,
  seedProjectGraph,
  seedUser,
  type TestDb,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";

const withDb = <T>(run: (database: TestDb) => Promise<T>) => withTestDb(run, { endTimeout: 2 });

describe("2-scope usage policy and journal integration", () => {
  test("installation and project compute policies tighten cleanly and summarize token usage by model", () =>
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
        policy: { ...defaultExecutionPolicy(), sandboxes: 10 },
        timezone: "UTC",
      });
      expect(instView.version).toBe(1);
      expect(instView.kabiro.sandboxes).toBe(10);

      await expect(
        policy.set(adminID, projectID, {
          commandID: uid(),
          version: 0,
          policy: { ...defaultExecutionPolicy(), sandboxes: 25 },
        }),
      ).rejects.toThrow("tighten");

      const projView = await policy.set(adminID, projectID, {
        commandID: uid(),
        version: 0,
        policy: { ...defaultExecutionPolicy(), sandboxes: 2 },
      });
      expect(projView.effective.sandboxes).toBe(2);

      const opID = `turn:${uid()}`;
      await journal.begin({
        id: opID,
        projectID,
        userID: devID,
        purpose: "coding",
        engine: "opencode",
        provider: "openai",
        model: "gpt-test",
      });
      await journal.record(opID, {
        eventID: "step:1",
        source: "step",
        outcome: "completed",
        counters: { input: 2_000_000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        occurredAt: new Date().toISOString(),
      });
      await journal.record(opID, {
        eventID: "step:1",
        source: "step",
        outcome: "completed",
        counters: { input: 2_000_000, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        occurredAt: new Date().toISOString(),
      });
      await journal.settle(opID, "completed");

      const summaryView = await policy.get(adminID, projectID);
      expect(summaryView.summary).toHaveLength(1);
      expect(summaryView.summary[0]).toMatchObject({
        provider: "openai",
        model: "gpt-test",
        purpose: "coding",
        steps: 1,
        input: "2000000",
        output: "100",
      });
      expect(summaryView.totalTokens).toMatchObject({
        input: "2000000",
        output: "100",
        steps: 1,
      });
    }));

  test("calendar month boundary excludes prior-month usage from current month summary", () =>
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
        policy: { ...defaultExecutionPolicy(), sandboxes: 5 },
        timezone: "Europe/Berlin",
      });

      await database.client`
        INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,steps,input_tokens,output_tokens,created_at,settled_at,outcome)
        VALUES('owned:expired',${projectID},${adminID},'coding','opencode','openai','gpt-test',1,5000,500,
          date_trunc('month',now() AT TIME ZONE 'Europe/Berlin') AT TIME ZONE 'Europe/Berlin' - interval '1 second',now(),'completed')`;

      const view = await policy.get(adminID, projectID);
      expect(view.summary).toEqual([]);
      expect(view.totalTokens.steps).toBe(0);
    }));
});
