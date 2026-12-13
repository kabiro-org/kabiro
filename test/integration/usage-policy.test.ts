import { describe, expect, test } from "bun:test";
import { drizzleTransaction } from "#db/client";
import { defaultExecutionPolicy } from "#domain/usage";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createContractRates } from "../../apps/kabiro/src/platform/usage/contract-rates";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { codingBudgetIn, createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import { createUsageService } from "../../apps/kabiro/src/platform/usage/service";
import { fixture } from "../fixtures/change-agent-turns";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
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
const zeroCounters = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const withDb = <T>(
  run: (database: Db) => Promise<T>,
  endOptions?: Parameters<Db["client"]["end"]>[0],
) =>
  withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect();
    try {
      return await run(database);
    } finally {
      await database.client.end(endOptions);
    }
  });

async function recordUsage(
  journal: ReturnType<typeof createUsageJournal>,
  op: Parameters<ReturnType<typeof createUsageJournal>["begin"]>[0],
  event: Partial<Parameters<ReturnType<typeof createUsageJournal>["record"]>[1]>,
) {
  await journal.begin(op);
  await journal.record(op.id, {
    eventID: "step:1",
    source: "step",
    outcome: "completed",
    counters: zeroCounters,
    occurredAt: new Date().toISOString(),
    ...event,
  });
}

describe("usage policy", () => {
  test(
    "calendar reset excludes expired unknowns and concurrent threshold requests admit no new Coding",
    () =>
      withDb(async (database) => {
        const [first, second] = [
          await fixture(undefined, undefined, database),
          await fixture(undefined, undefined, database),
        ];
        await database.client`INSERT INTO kabiro.installation_setting(key,state,payload,updated_by)
        VALUES('execution_policy','ready',${JSON.stringify({ version: 1, policy: { ...defaultExecutionPolicy(), codingUSD: 1 }, timezone: "Europe/Berlin", updatedBy: first.userID, updatedAt: new Date().toISOString() })}::jsonb,${first.userID})`;
        await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
        VALUES('owned:expired',${first.projectID},${first.userID},'coding','opencode','owned','exact',
          date_trunc('month',now() AT TIME ZONE 'Europe/Berlin') AT TIME ZONE 'Europe/Berlin'-interval '1 second',now(),'unknown')`;
        const read = () => database.client.begin((sql) => codingBudgetIn(sql, first.projectID));
        const reset = await read();
        expect(reset.allowed).toBe(true);
        expect(reset.scopes.every((s) => s.knownNanoUSD === "0" && !s.incomplete)).toBe(true);
        const [period] = await database.client<{ reset: Date }[]>`
        SELECT (date_trunc('month',now() AT TIME ZONE 'Europe/Berlin')+interval '1 month') AT TIME ZONE 'Europe/Berlin' AS reset`;
        expect(reset.scopes[0]?.reset).toBe(period && new Date(period.reset).toISOString());

        const journal = createUsageJournal(database);
        await recordUsage(
          journal,
          {
            id: "owned:current",
            projectID: first.projectID,
            userID: first.userID,
            purpose: "coding",
            engine: "opencode",
            provider: "owned",
            model: "exact",
            rate: unitRate(),
          },
          { counters: { ...zeroCounters, input: 1_000_000 } },
        );
        const requests = await Promise.allSettled(
          [first, second].map((work) =>
            createChangeAdmission(database, "owned-model").admit(work.changeID, work.userID, {
              kind: "change-prompt",
              commandId: uid(),
              text: "Must not start at the shared threshold",
            }),
          ),
        );
        expect(
          requests.every((r) => r.status === "rejected" && r.reason?.code === "conflict"),
        ).toBe(true);
        expect(await database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
        expect(
          (await database.client.begin((sql) => codingBudgetIn(sql, second.projectID))).reason,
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
        expect([updated.allowed, updated.reason, updated.scopes[0]?.incomplete]).toEqual([
          true,
          null,
          true,
        ]);
      }),
    60_000,
  );

  test(
    "policy commands serialize versions, replay exact intent and enforce Project tightening and budgets",
    () =>
      withDb(async (database) => {
        const [member, outsider] = [uid(), uid()];
        const policy = createUsagePolicy(database);
        const journal = createUsageJournal(database);
        const { userId: manager, projectId: project } = await database.client.begin(async (sql) => {
          const seeded = await seedProjectGraph(sql, {
            userName: "Owned usage",
            projectName: "Owned usage",
            membership: false,
          });
          await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${seeded.userId}`;
          for (const user of [member, outsider])
            await sql`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${user},'Owned usage',${`${user}@kabiro.local`},true)`;
          await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${seeded.projectId},${member},'product-contributor',false,${seeded.userId})`;
          return seeded;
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
        await expect(policy.set(manager, null, command)).rejects.toMatchObject({
          code: "conflict",
        });
        await expect(
          policy.set(manager, null, { ...command, policy: { ...command.policy, codingUSD: 2 } }),
        ).rejects.toMatchObject({ code: "conflict" });
        const concurrent = await Promise.allSettled(
          [1, 2].map(() => policy.set(manager, null, { ...command, commandID: uid(), version: 1 })),
        );
        expect(concurrent.map((v) => v.status).sort()).toEqual(["fulfilled", "rejected"]);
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

        const read = () => database.client.begin((sql) => codingBudgetIn(sql, project));
        expect((await read()).allowed).toBe(true);
        await recordUsage(
          journal,
          {
            id: "owned:coding",
            projectID: project,
            userID: member,
            purpose: "coding",
            engine: "opencode",
            provider: "owned",
            model: "exact",
            rate: unitRate(),
          },
          { counters: { ...zeroCounters, input: 500_000 } },
        );
        expect((await read()).reason).toBe("coding-budget-used");
        await recordUsage(
          journal,
          {
            id: "owned:research",
            projectID: project,
            userID: member,
            purpose: "research",
            engine: "mastra",
            provider: "owned",
            model: "exact",
            rate: null,
          },
          {
            eventID: "unknown",
            source: "unobserved",
            outcome: "unknown",
            counters: {
              input: null,
              output: null,
              cacheRead: null,
              cacheWrite: null,
              reasoning: null,
            },
          },
        );
        expect([(await read()).reason, (await read()).timezone]).toEqual([
          "coding-budget-used",
          "Europe/Berlin",
        ]);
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

        const { projectId: otherProject } = await seedProjectGraph(database.client, {
          existingUserId: manager,
          projectName: "Other Project",
          repositoryUrl: "https://example.invalid/private.git",
          membership: false,
        });
        for (const [id, projectID, userID, model] of [
          ["owned:manager-detail", project, manager, "other-member-model"],
          ["owned:private-detail", otherProject, manager, "other-project-model"],
        ] as const)
          await recordUsage(
            journal,
            {
              id,
              projectID,
              userID,
              purpose: "research",
              engine: "mastra",
              provider: "owned",
              model,
              rate: null,
            },
            { eventID: "step", counters: { ...zeroCounters, input: 1, output: 1 } },
          );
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
      }),
    60_000,
  );
});

describe("usage journal", () => {
  test(
    "usage journal serializes replay, freezes attribution/rates and retains two calendar months",
    () =>
      withDb(
        async (database) => {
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
          await expect(
            database.client.begin(async (transaction) => {
              const nested = createUsageJournal({
                ...database,
                client: transaction,
                db: drizzleTransaction(transaction),
              });
              await nested.begin({ ...operation, id: "owned:rolled-back" });
              await nested.record("owned:rolled-back", observation);
              expect([
                ...(await transaction`SELECT steps FROM kabiro.usage_operation WHERE id='owned:rolled-back'`),
              ]).toEqual([{ steps: 1 }]);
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
          expect(
            (
              await database.client`SELECT sum(steps)::integer AS count,sum(known_nano_usd)::text AS cost FROM kabiro.usage_operation`
            )[0],
          ).toEqual({ count: 1, cost: "729000" });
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
              tiers: [{ ...fixtureValue(operation.rate.tiers[0], "tier"), input: 99 }],
            },
          });
          await journal.record(operation.id, { ...observation, eventID: "step:2" });
          expect(
            (
              await database.client<
                Array<{ steps: number; cost: string }>
              >`SELECT steps,known_nano_usd::text AS cost FROM kabiro.usage_operation WHERE id=${operation.id}`
            )[0],
          ).toEqual({ steps: 2, cost: "1458000" });
          await journal.advance(operation.id, "session", 1);
          expect(await journal.cursor(operation.id, "session")).toBe(10);
          await journal.settle(operation.id, "completed");
          await journal.settle(operation.id, "failed");
          expect(
            (
              await database.client<
                Array<{
                  outcome: string;
                  active_event_ids: Record<string, string>;
                  replay_cursors: Record<string, unknown>;
                }>
              >`SELECT outcome,active_event_ids,replay_cursors FROM kabiro.usage_operation WHERE id=${operation.id}`
            )[0],
          ).toEqual({ outcome: "completed", active_event_ids: {}, replay_cursors: {} });
          const [created] = await database.client<
            { retention_at: Date }[]
          >`SELECT created_at + interval '2 months' AS retention_at FROM kabiro.usage_operation WHERE id=${operation.id}`;
          const retentionCutoff = new Date(fixtureValue(created, "created").retention_at);
          const pruneAfter = new Date(retentionCutoff.getTime() + 1000);
          expect(await journal.prune(new Date(retentionCutoff.getTime() - 1))).toBe(false);
          expect(await journal.prune(pruneAfter)).toBe(true);
          expect(await journal.cursor(operation.id, "session")).toBe(0);
          await journal.begin({ ...operation, id: "owned:unsettled" });
          await journal.record("owned:unsettled", observation);
          expect(await journal.prune(pruneAfter)).toBe(false);
          await journal.abandon("owned:unsettled");
          expect(
            (
              await database.client<
                Array<{
                  outcome: string;
                  steps: number;
                  has_unknown: boolean;
                  active_event_ids: Record<string, string>;
                }>
              >`SELECT outcome,steps,has_unknown,active_event_ids FROM kabiro.usage_operation WHERE id='owned:unsettled'`
            )[0],
          ).toEqual({ outcome: "unknown", steps: 1, has_unknown: true, active_event_ids: {} });
          await expect(journal.record("unadmitted", observation)).rejects.toThrow(
            "admitted before observation",
          );
        },
        { timeout: 2 },
      ),
    60_000,
  );
});

describe("coding budget", () => {
  test.each(["retained session", "before session"] as const)(
    "failed capacity admission exposes failure instead of automatic wait without erasing the refusal: %s",
    (phase) =>
      withOwnedResource(fixture, async (owned) => {
        const controller = owned.controller();
        try {
          if (phase === "before session")
            await owned.database
              .client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${owned.changeID}`;
          const accepted = await createChangeAdmission(owned.database, "owned-model").admit(
            owned.changeID,
            owned.userID,
            phase === "before session"
              ? { kind: "change-start", commandId: uid() }
              : { kind: "change-prompt", commandId: uid(), text: "Wait for owned capacity" },
          );
          await owned.database
            .client`UPDATE kabiro.runtime_attempt SET state='starting', meta=meta || '{"computeWaitReason":"compute-capacity"}'::jsonb WHERE id=${owned.attemptID}`;
          const readReason = () =>
            owned.database
              .client`SELECT meta->>'computeWaitReason' AS reason FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
          const before = await readReason();
          expect((await controller.get(owned.changeID, undefined, false, false)).computeWait).toBe(
            "compute-capacity",
          );
          const store = createAgentTurnStore(owned.database);
          const leased = await store.claimPending(accepted.turn.id);
          if (!leased?.ownerToken) throw Error("Owned capacity turn lease missing");
          expect(
            await store.failPending(
              leased.id,
              leased.ownerToken,
              "Owned capacity admission failed",
            ),
          ).toBe(true);
          const failed = await controller.get(owned.changeID, undefined, false, false);
          expect([failed.state, failed.computeWait]).toEqual(["failed", null]);
          expect(await readReason()).toEqual(before);
          expect([(await store.get(leased.id))?.state, owned.requests()]).toEqual(["failed", 0]);
        } finally {
          await controller.shutdown();
        }
      }),
    60_000,
  );
});
