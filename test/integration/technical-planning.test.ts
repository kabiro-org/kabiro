import { expect, test } from "bun:test";
import { technicalPlanningBaseInput } from "#domain/requirement/technical-design";
import { createAccessController } from "../../apps/kabiro/src/access/controller";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agent/turn-record";
import { createChangeController } from "../../apps/kabiro/src/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/change/document";
import { createTicketService } from "../../apps/kabiro/src/change/service";
import { appendConversationEntry } from "../../apps/kabiro/src/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/project-agent/controller";
import { persistProjectOutput } from "../../apps/kabiro/src/project-agent/effects";
import { admittedTicketContext } from "../../apps/kabiro/src/project-agent/ticket-context";
import { renderArchitectureDiagrams } from "../../apps/kabiro/src/technical-design/diagrams";
import {
  saveTechnicalDesignIn,
  technicalPlanningOutstandingIn,
} from "../../apps/kabiro/src/technical-design/store";
import { envForgejoClient } from "../fixtures/env-forge-client";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { planningDesign, planningProduct } from "../fixtures/technical-planning";
import { fixtureValue } from "../fixtures/value";

test("technical revisions are exact, immutable, retry-safe and developer-only", async () => {
  const host = await kabiroProcess();
  const db = host.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const ticketID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by)
      VALUES(${ticketID},${owned.projectID},'Export invoices','ready',${owned.userID})`;
    const documents = createTicketDocumentController(db);
    const product = await documents.save(ticketID, owned.userID, {
      commandId: crypto.randomUUID(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      title: "Export invoices",
      description: "",
      requirement: planningProduct,
    });
    const id = crypto.randomUUID();
    const base = {
      requirementRevisionId: fixtureValue(
        product.requirementRevisionId,
        "product.requirementRevisionId",
      ),
      documentId: product.id,
      previousDesignId: null,
      sourceCommit: "a".repeat(40),
    };
    const renders = await renderArchitectureDiagrams(planningDesign);
    const input = {
      id,
      ticketID,
      userID: owned.userID,
      base,
      content: planningDesign,
      citations: [
        {
          source: "code" as const,
          id: owned.projectID,
          label: "Inspected invoices",
          path: "src/invoices.ts",
          commitSha: base.sourceCommit,
        },
      ],
      renders,
    };
    await db.client.begin((sql) => saveTechnicalDesignIn(sql, input));
    await db.client.begin((sql) => saveTechnicalDesignIn(sql, input));
    expect(
      await db.client`SELECT id FROM kabiro.technical_design_revision WHERE ticket_id=${ticketID}`,
    ).toHaveLength(1);
    await expect(
      (async () => {
        await db.client`UPDATE kabiro.technical_design_revision SET source_commit=${"b".repeat(40)} WHERE id=${id}`;
      })(),
    ).rejects.toThrow();
    const unused = async () => {
      throw new Error("This read-only proof starts no Build.");
    };
    const service = createTicketService({
      database: db,
      access: createAccessController(db),
      documents,
      trash: { trash: unused, restore: unused },
      changes: { start: unused },
      agent: { admitStartIn: unused },
    });
    const detail = await service.detail(owned.userID, ticketID);
    expect(detail.technicalDesigns?.[0]?.content).toEqual(planningDesign);
    expect(detail.technicalDesigns?.[0]?.diagramRenders[0]).toContain("<svg");
    const editID = crypto.randomUUID();
    const edited = { ...planningDesign, diagrams: [] };
    expect(
      await service.saveTechnicalDesign(owned.userID, ticketID, {
        commandId: editID,
        expectedRevisionId: id,
        content: edited,
      }),
    ).toEqual({ id: editID });
    const history = await service.detail(owned.userID, ticketID);
    expect(history.technicalDesigns?.map((design) => design.id)).toEqual([editID, id]);
    expect(history.technicalDesigns?.[0]).toMatchObject({
      requirementRevisionId: product.requirementRevisionId,
      sourceCommit: base.sourceCommit,
      content: edited,
      citations: input.citations,
      approved: false,
      authorKind: "human",
    });
    expect(history.technicalDesigns?.[0]?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    await expect(
      service.saveTechnicalDesign(owned.userID, owned.ticketID, {
        commandId: crypto.randomUUID(),
        expectedRevisionId: editID,
        content: edited,
      }),
    ).rejects.toThrow("unavailable");
    await db.client`UPDATE kabiro.project_membership SET role='product-contributor'
      WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const contributor = await service.detail(owned.userID, ticketID);
    expect(contributor.technicalDesignPresent).toBe(true);
    expect(contributor.technicalDesigns).toEqual([]);
    await expect(
      service.saveTechnicalDesign(owned.userID, ticketID, {
        commandId: crypto.randomUUID(),
        expectedRevisionId: id,
        content: planningDesign,
      }),
    ).rejects.toThrow();
    await db.client`UPDATE kabiro.project_membership SET role='developer'
      WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const changed = await documents.save(ticketID, owned.userID, {
      commandId: crypto.randomUUID(),
      expectedVersion: product.ticketVersion,
      expectedDocumentId: product.id,
      requirementRevisionId: product.requirementRevisionId,
      title: "Export invoices",
      description: "",
      requirement: { ...planningProduct, summary: "A different product scope" },
    });
    expect(changed.requirementRevisionId).not.toBe(product.requirementRevisionId);
    await expect(
      db.client.begin((sql) =>
        saveTechnicalDesignIn(sql, {
          ...input,
          id: crypto.randomUUID(),
          base: { ...base, previousDesignId: id },
        }),
      ),
    ).rejects.toThrow("Ticket changed");
    expect(
      await db.client`SELECT id FROM kabiro.requirement_approval WHERE ticket_id=${ticketID}`,
    ).toHaveLength(0);
  } finally {
    await db.client.end();
    await host.dispose();
  }
}, 60_000);

test("full Planning confirmation durably admits exactly one technical task against the pinned source", async () => {
  const host = await kabiroProcess();
  const db = host.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const ticketID = crypto.randomUUID(),
      conversationID = crypto.randomUUID(),
      commandID = crypto.randomUUID();
    const requestDetails =
      "Observed failure in test/invoices.test.ts:42: expected 200, received 502. " +
      "Use the existing reference commit 1234567890abcdef1234567890abcdef12345678. " +
      "Keep the synthetic endpoint and do not call production.";
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES(${ticketID},${owned.projectID},'Export invoices',${requestDetails},'ready',${owned.userID})`;
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
      VALUES(${conversationID},${owned.projectID},${ticketID},'plan',${owned.userID})`;
    const turn: AgentTurnRecord = {
      id: crypto.randomUUID(),
      commandId: commandID,
      state: "completed",
      ownerToken: null,
      ownerExpiresAt: null,
      outcomeSummary: null,
      command: {
        kind: "project-message",
        commandId: commandID,
        conversationId: conversationID,
        projectId: owned.projectID,
        ticketId: ticketID,
        createdBy: owned.userID,
        text: "Plan product and tech",
        intent: "full-planning",
        sourceCommit: "a".repeat(40),
      },
      authority: {
        mode: "plan",
        modelId: "owned-planner",
        conversationVersion: 1,
        skillRevisionIds: [],
        requiredSkillRevisionIds: [],
      },
    };
    await db.client.begin(async (sql) => {
      const ticketContext = await admittedTicketContext(sql, owned.projectID, ticketID);
      await appendConversationEntry(sql, conversationID, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: "Plan product and tech",
        payload: {
          commandId: commandID,
          ticketContext,
          intent: "full-planning",
          sourceCommit: "a".repeat(40),
        },
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
      });
      await persistProjectOutput(
        sql,
        turn,
        {
          kind: "requirement",
          message: "Confirm the product scope.",
          ticket: { title: "Export invoices", description: "A shorter model-written summary." },
          requirement: planningProduct,
          citations: [],
        },
        false,
        undefined,
        "a".repeat(40),
      );
    });
    const [proposal] = await db.client<
      { id: string; payload: { ticket: { title: string; description: string } } }[]
    >`SELECT id,payload FROM kabiro.conversation_entry WHERE conversation_id=${conversationID} AND kind='requirement'`;
    expect(proposal?.payload.ticket.description).toBe(requestDetails);
    const controller = createProjectAgentController(db);
    const documents = createTicketDocumentController(db, (sql, input) =>
      controller.admitTechnicalIn(sql, input),
    );
    const input = {
      commandId: crypto.randomUUID(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      proposalEntryId: fixtureValue(proposal, "proposal").id,
      title: "Export invoices",
      description: fixtureValue(proposal, "proposal").payload.ticket.description,
      requirement: planningProduct,
    };
    const confirmed = await documents.save(ticketID, owned.userID, input);
    expect(await documents.save(ticketID, owned.userID, input)).toEqual(confirmed);
    const tasks = await db.client<{ input: Record<string, unknown>; state: string }[]>`
      SELECT input,state FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.state).toBe("pending");
    expect(tasks[0]?.input).toMatchObject({
      intent: "technical-planning",
      sourceCommit: "a".repeat(40),
      commandId: input.commandId,
    });
    expect(
      await db.client`SELECT id FROM kabiro.requirement_approval WHERE ticket_id=${ticketID}`,
    ).toHaveLength(0);
    const [entry] = await db.client<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM kabiro.conversation_entry WHERE payload->>'commandId'=${input.commandId}`;
    expect(entry?.payload["technicalBase"]).toMatchObject({
      requirementRevisionId: confirmed.requirementRevisionId,
      documentId: confirmed.id,
    });
    expect(entry?.payload["ticketContext"]).toMatchObject({ description: requestDetails });
    expect(
      await db.client.begin((sql) =>
        technicalPlanningOutstandingIn(sql, ticketID, confirmed.requirementRevisionId),
      ),
    ).toBe(true);
    const designID = crypto.randomUUID();
    const technicalBase = technicalPlanningBaseInput.parse(entry?.payload["technicalBase"]);
    await db.client.begin((sql) =>
      saveTechnicalDesignIn(sql, {
        id: designID,
        ticketID,
        userID: owned.userID,
        base: technicalBase,
        content: { ...planningDesign, diagrams: [] },
        renders: [],
        citations: [],
      }),
    );
    expect(
      await db.client.begin((sql) =>
        technicalPlanningOutstandingIn(sql, ticketID, confirmed.requirementRevisionId),
      ),
    ).toBe(false);
    const unused = async () => {
      throw new Error("Editing a technical document must not start Coding or inference");
    };
    const service = createTicketService({
      database: db,
      access: createAccessController(db),
      documents,
      trash: { trash: unused, restore: unused },
      changes: { start: unused },
      agent: { admitStartIn: unused },
    });
    const manualID = crypto.randomUUID();
    await service.saveTechnicalDesign(owned.userID, ticketID, {
      commandId: manualID,
      expectedRevisionId: designID,
      content: { ...planningDesign, diagrams: [] },
    });
    const [manual] = await db.client`
      SELECT planning_turn_id AS request,source_commit AS source,
        requirement_revision_id AS revision,previous_revision_id AS previous
      FROM kabiro.technical_design_revision WHERE id=${manualID}`;
    expect(manual).toEqual({
      request: technicalBase.requestId,
      source: "a".repeat(40),
      revision: confirmed.requirementRevisionId,
      previous: designID,
    });
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
    ).toHaveLength(1);
  } finally {
    await db.client.end();
    await host.dispose();
  }
}, 60_000);

test("Implement freezes the exact technical revision, rejects stale source and passes the design into Build", async () => {
  const host = await kabiroProcess();
  const db = host.connect();
  const env = {
    KABIRO_FORGEJO_API_URL: process.env["KABIRO_FORGEJO_API_URL"],
    KABIRO_FORGEJO_TOKEN: process.env["KABIRO_FORGEJO_TOKEN"],
    KABIRO_FORGEJO_OWNER: process.env["KABIRO_FORGEJO_OWNER"],
  };
  let head = "b".repeat(40);
  const forge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/repos/owned/planning"))
        return Response.json({
          owner: { login: "owned" },
          name: "planning",
          default_branch: "main",
        });
      if (path.endsWith("/branches/main"))
        return Response.json({ name: "main", commit: { id: head } });
      return new Response(null, { status: 404 });
    },
  });
  try {
    const owned = await fixture(undefined, undefined, db),
      ticketID = crypto.randomUUID();
    await db.client`UPDATE kabiro.project SET repository_url=${`http://127.0.0.1:${forge.port}/owned/planning.git`} WHERE id=${owned.projectID}`;
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by) VALUES(${ticketID},${owned.projectID},'Export invoices','ready',${owned.userID})`;
    const documents = createTicketDocumentController(db);
    const product = await documents.save(ticketID, owned.userID, {
      commandId: crypto.randomUUID(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      title: "Export invoices",
      description: "",
      requirement: planningProduct,
    });
    const designID = crypto.randomUUID();
    await db.client.begin((sql) =>
      saveTechnicalDesignIn(sql, {
        id: designID,
        ticketID,
        userID: owned.userID,
        base: {
          requirementRevisionId: fixtureValue(
            product.requirementRevisionId,
            "product.requirementRevisionId",
          ),
          documentId: product.id,
          previousDesignId: null,
          sourceCommit: "a".repeat(40),
        },
        content: { ...planningDesign, diagrams: [] },
        citations: [],
        renders: [],
      }),
    );
    Object.assign(process.env, {
      KABIRO_FORGEJO_API_URL: `http://127.0.0.1:${forge.port}/api/v1`,
      KABIRO_FORGEJO_TOKEN: "owned-token",
      KABIRO_FORGEJO_OWNER: "owned",
    });
    const changes = createChangeController(
      db,
      { stop: async () => null },
      undefined,
      undefined,
      envForgejoClient(),
    );
    const admission = createChangeAdmission(db, "owned-coding-model"),
      commandID = crypto.randomUUID();
    const input = {
      commandID,
      revisionID: fixtureValue(product.requirementRevisionId, "product.requirementRevisionId"),
      technicalDesignRevisionID: designID,
      admitBuild: (sql: Parameters<typeof admission.admitIn>[0], changeID: string) =>
        admission.admitIn(sql, changeID, owned.userID, {
          kind: "change-start",
          commandId: commandID,
        }),
    };
    const { technicalDesignRevisionID: _designID, ...withoutDesign } = input;
    await expect(changes.start(ticketID, owned.userID, withoutDesign)).rejects.toThrow(
      "current technical design",
    );
    await expect(changes.start(ticketID, owned.userID, input)).rejects.toThrow("source changed");
    expect(
      await db.client`SELECT id FROM kabiro.requirement_approval WHERE ticket_id=${ticketID}`,
    ).toHaveLength(0);
    head = "a".repeat(40);
    const change = await changes.start(ticketID, owned.userID, input);
    const [scope] = await db.client<{ technicalID: string; prompt: string }[]>`
      SELECT approval.technical_design_revision_id AS "technicalID",intent.prompt_text AS prompt
      FROM kabiro.requirement_approval approval JOIN kabiro.change change ON change.requirement_approval_id=approval.id
      JOIN kabiro.agent_turn turn ON turn.change_id=change.id
      JOIN kabiro.change_agent_turn_intent intent ON intent.turn_id=turn.id WHERE change.id=${fixtureValue(change, "change").id}`;
    expect(scope?.technicalID).toBe(designID);
    expect(scope?.prompt).toContain("Approved technical design:");
    expect(scope?.prompt).toContain(JSON.stringify(planningDesign.proposedChanges));
    await expect(
      documents.save(ticketID, owned.userID, {
        commandId: crypto.randomUUID(),
        expectedVersion: product.ticketVersion,
        expectedDocumentId: product.id,
        requirementRevisionId: product.requirementRevisionId,
        title: "Export invoices",
        description: "",
        requirement: planningProduct,
      }),
    ).rejects.toThrow();
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await forge.stop(true);
    await db.client.end();
    await host.dispose();
  }
}, 60_000);
