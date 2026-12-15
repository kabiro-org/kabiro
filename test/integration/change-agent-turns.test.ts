import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import { agentTurn, libraryItem } from "#db/schema";
import { canonicalRequirementContent } from "#domain/requirement";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createChangeAgentTransport } from "../../apps/kabiro/src/agents/agent/transport";
import { readTurnObservation } from "../../apps/kabiro/src/agents/agent/turn-observation";
import { createModelConnections } from "../../apps/kabiro/src/agents/models/connections";
import type { StoredModelConnection } from "../../apps/kabiro/src/agents/models/secrets";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { createMemorySecrets, uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

type OwnedFixture = Awaited<ReturnType<typeof fixture>>;

const withOwned = <T>(fn: (owned: OwnedFixture) => Promise<T>, canonical?: string) =>
  withOwnedResource(() => fixture(canonical), fn);

const until = (check: () => Promise<boolean>, timeoutMs = 5_000) =>
  eventually(check, Boolean, "Owned Build assertion did not become true", timeoutMs);

describe("Change Agent turns lifecycle, admission, stop & transport", () => {
  const ownedTest = (name: string, fn: (owned: OwnedFixture) => Promise<void>) =>
    test(name, () => withOwned(fn), 30_000);

  ownedTest(
    "readTurnObservation keeps exact context, pinned provider and Skill order without leaking private inputs",
    async (owned) => {
      const sql = owned.database.client;
      const conversationID = uid();
      await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by) VALUES (${conversationID}, ${owned.projectID}, ${owned.ticketID}, 'build', ${owned.userID})`;
      const [connectionID, skillA, skillB, turnID] = [uid(), uid(), uid(), uid()];
      const [manager] = await sql<
        { id: string }[]
      >`SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL LIMIT 1`;
      if (!manager) throw new Error("Missing manager");
      const models = createModelConnections(
        owned.database,
        createMemorySecrets(new Map<string, StoredModelConnection>()),
        "owned-projection-key",
        [],
        async () => {
          throw new Error("No inference");
        },
      );
      await models.save(manager.id, {
        commandID: uid(),
        connectionID,
        version: 0,
        provider: "openai",
        endpoint: null,
        apiKey: "private-key",
      });
      await owned.database.db.insert(libraryItem).values(
        [skillA, skillB].map((id, i) => ({
          id: uid(),
          kind: "skill" as const,
          storageKey: `proj-${i}-${id}`,
          scope: "personal" as const,
          ownerId: owned.userID,
          latestRevision: i + 1,
          currentRevisionId: id,
          currentContent: { name: `Public Skill ${i}`, instructions: "private-skill-body" },
          currentContentDigest: "a".repeat(64),
          currentCreatedBy: owned.userID,
          currentCreatedAt: new Date(),
        })),
      );
      await owned.database.db.insert(agentTurn).values({
        id: turnID,
        commandId: uid(),
        projectId: owned.projectID,
        ticketId: owned.ticketID,
        conversationId: conversationID,
        changeId: owned.changeID,
        createdBy: owned.userID,
        state: "running",
        ownerToken: uid(),
        ownerExpiresAt: expression`clock_timestamp() + interval '1 minute'`,
        input: { kind: "change-prompt", commandId: uid(), text: "private-command-body" },
        authority: {
          mode: "build",
          modelId: buildModelID,
          requirementRevisionId: owned.revisionID,
          codingReasoning: "medium",
          modelConnection: { connectionID, version: 1 },
          skillRevisionIds: [skillB, skillA],
          requiredSkillRevisionIds: [],
        },
        meta: {},
      });
      const obs = await readTurnObservation(owned.database, { changeID: owned.changeID, turnID });
      expect(obs).toMatchObject({
        id: turnID,
        state: "running",
        modelId: buildModelID,
        provider: "openai",
        skills: [
          { revisionId: skillB, name: "Public Skill 1" },
          { revisionId: skillA, name: "Public Skill 0" },
        ],
      });
      expect(JSON.stringify(obs)).not.toContain("private-");
    },
  );

  ownedTest(
    "change admission replays idempotently by commandId and blocks unapproved newer requirements",
    async (owned) => {
      const admission = createChangeAdmission(owned.database, buildModelID);
      const commandId = uid();
      const first = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId,
        text: "Fix pagination",
      });
      const replay = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId,
        text: "Fix pagination",
      });
      expect(first.replayed).toBe(false);
      expect(replay).toEqual({ turn: first.turn, replayed: true });

      const store = createAgentTurnStore(owned.database);
      const owner = await store.claimPending(first.turn.id);
      if (!owner?.ownerToken) throw new Error("Missing claim");
      await store.beginDispatch(first.turn.id, owner.ownerToken);
      await store.settle(first.turn.id, owner.ownerToken, "completed", "Done");

      const canonical = canonicalRequirementContent({
        summary: "New unapproved Requirements",
        acceptanceCriteria: ["Requires approval"],
        nonGoals: [],
      });
      await owned.database
        .client`INSERT INTO kabiro.ticket_revision(id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by)
        SELECT ${uid()}, ticket_id, 'requirement', ordinal + 1, ${canonical}, ${createHash("sha256").update(canonical).digest("hex")}, created_by
        FROM kabiro.ticket_revision WHERE id = ${owned.revisionID} AND kind = 'requirement'`;

      await expect(
        admission.admit(owned.changeID, owned.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text: "Should fail on unapproved requirement",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    },
  );

  ownedTest(
    "prompt dispatches to OpenCode, settles on completion, and commits candidate",
    async (owned) => {
      const ctl = owned.controller();
      const cmd = uid();
      await ctl.prompt(owned.changeID, "Implement requested change", owned.userID, cmd);
      await owned.requested;
      owned.release();
      await until(async () => (await owned.turn(cmd))?.state === "completed");
      await until(async () => (await ctl.get(owned.changeID)).state === "committed");
      expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
    },
  );

  ownedTest(
    "Stop persists intent, confirms interruption, and settles active turn as stopped",
    async (owned) => {
      const ctl = owned.controller();
      const cmd = uid();
      await ctl.prompt(owned.changeID, "Long implementation turn", owned.userID, cmd);
      await owned.requested;
      const stopped = await ctl.stop(owned.changeID);
      owned.release();
      expect(stopped.state).toBe("stopped");
      await until(async () => (await owned.turn(cmd))?.state === "stopped");
      const stop = createChangeAgentStop(owned.database, owned.hub);
      expect(await stop.confirm(owned.changeID)).toBe(true);
    },
  );

  test("bootstrap intent retains the full valid Requirement content without truncation", () => {
    const longCriterion = "Preserve complete approved requirement criteria. ".repeat(150);
    const canonical = canonicalRequirementContent({
      summary: "Large specification",
      acceptanceCriteria: [longCriterion],
      nonGoals: [],
    });
    return withOwned(async (owned) => {
      const admission = createChangeAdmission(owned.database, buildModelID);
      const { turn } = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: uid(),
      });
      const intent = await admission.intent(turn.id);
      expect(intent.text).toContain(longCriterion);
    }, canonical);
  }, 30_000);

  ownedTest(
    "change agent transport forwards only while turn holds live owner lease",
    async (owned) => {
      const admission = createChangeAdmission(owned.database, buildModelID);
      const { turn } = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Transport check",
      });
      const store = createAgentTurnStore(owned.database);
      const claimed = await store.claimPending(turn.id);
      if (!claimed?.ownerToken) throw new Error("Missing claim");
      await store.beginDispatch(turn.id, claimed.ownerToken);

      const transport = createChangeAgentTransport(
        owned.database,
        owned.hub,
        owned.attemptID,
        turn.id,
        claimed.ownerToken,
      );
      const okRes = await transport(
        new Request("http://opencode.runtime/api/location"),
        "/api/location",
      );
      expect(okRes.status).toBe(200);

      await store.settle(turn.id, claimed.ownerToken, "completed", "Finished");
      await expect(
        transport(new Request("http://opencode.runtime/api/location"), "/api/location"),
      ).rejects.toThrow();
    },
  );
});
