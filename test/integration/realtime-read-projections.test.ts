import { expect, test } from "bun:test";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
} from "../../apps/kabiro/src/app/realtime/invalidation-hub";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { kabiroProcess } from "../fixtures/kabiro-process";

async function waitForEvent(
  events: ReadInvalidationEvent[],
  predicate: (event: ReadInvalidationEvent) => boolean,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await Bun.sleep(20);
  }
  return undefined;
}

test("read invalidations are atomic, content-free, scoped to current membership and private audiences", async () => {
  const host = await kabiroProcess();
  const database = host.connect(4);
  const hub = createReadInvalidationHub(database);
  const user = crypto.randomUUID(),
    colleague = crypto.randomUUID(),
    contributor = crypto.randomUUID();
  const project = crypto.randomUUID(),
    foreign = crypto.randomUUID(),
    ticket = crypto.randomUUID();
  const shared = crypto.randomUUID(),
    personal = crypto.randomUUID();
  const userEvents: ReadInvalidationEvent[] = [];
  const colleagueEvents: ReadInvalidationEvent[] = [];
  const contributorEvents: ReadInvalidationEvent[] = [];
  const rawPayloads: string[] = [];
  const rawListener = database.coordination();
  let rawMeta: { unlisten(): Promise<void> } | undefined;
  try {
    for (const id of [user, colleague, contributor])
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned read proof',${`${id}@read.test`})`;
    for (const id of [project, foreign])
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${id},${`reads-${id}`},'Read proof','https://example.invalid/read.git','main','.kabiro/actor-template.json',${user})`;
    for (const [id, role] of [
      [user, "developer"],
      [colleague, "developer"],
      [contributor, "product-contributor"],
    ] as const)
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${project},${id},${role},${user})`;
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by)
      VALUES(${ticket},${project},'Read proof',${user})`;
    await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by)
      VALUES(${shared},${project},${ticket},${user}),(${personal},${project},NULL,${user})`;

    rawMeta = await rawListener.listen("kabiro_read_invalidation", (payload) => {
      rawPayloads.push(payload);
    });
    const unsubUser = await hub.subscribe(user, (event) => userEvents.push(event));
    const unsubColleague = await hub.subscribe(colleague, (event) => colleagueEvents.push(event));
    const unsubContributor = await hub.subscribe(contributor, (event) =>
      contributorEvents.push(event),
    );
    const clear = () => {
      userEvents.length = 0;
      colleagueEvents.length = 0;
      contributorEvents.length = 0;
    };

    // No-op updated_at must not emit an invalidation.
    await database.client`UPDATE kabiro.ticket SET updated_at=now() WHERE id=${ticket}`;
    await Bun.sleep(100);
    expect(userEvents).toEqual([]);

    // Rolled-back writes must never emit notifications.
    await expect(
      database.client.begin(async (sql) => {
        await sql`UPDATE kabiro.ticket SET title='Rolled back' WHERE id=${ticket}`;
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await Bun.sleep(100);
    expect(userEvents).toEqual([]);

    // Committed ticket change notifies authorized project members.
    await database.client`UPDATE kabiro.ticket SET title='Committed' WHERE id=${ticket}`;
    expect(
      await waitForEvent(
        userEvents,
        (event) => event.scope === "ticket" && event.resourceId === ticket,
      ),
    ).toBeDefined();
    clear();

    // Developer-only conversation entry reaches developers, never product-contributors.
    await database.client`INSERT INTO kabiro.conversation_entry
      (id,conversation_id,ordinal,kind,actor,mode,body,payload,created_by)
      VALUES(${crypto.randomUUID()},${shared},1,'user-message','user','plan','Developer-only technical source',
        ${JSON.stringify({ visibility: "developer" })}::jsonb,${user})`;
    expect(
      await waitForEvent(
        userEvents,
        (event) => event.scope === "conversation" && event.resourceId === ticket,
      ),
    ).toBeDefined();
    await Bun.sleep(100);
    expect(
      contributorEvents.filter(
        (event) => event.scope === "conversation" && event.resourceId === ticket,
      ),
    ).toEqual([]);
    clear();

    // Personal conversation entry reaches only its creator, never colleagues.
    await database.client`INSERT INTO kabiro.conversation_entry
      (id,conversation_id,ordinal,kind,actor,mode,body,payload,created_by)
      VALUES(${crypto.randomUUID()},${personal},1,'user-message','user','plan','Private research prompt',
        '{}'::jsonb,${user})`;
    expect(
      await waitForEvent(
        userEvents,
        (event) => event.scope === "conversation" && event.resourceId === project,
      ),
    ).toBeDefined();
    await Bun.sleep(100);
    expect(
      colleagueEvents.filter(
        (event) => event.scope === "conversation" && event.resourceId === project,
      ),
    ).toEqual([]);
    clear();

    // Ticket follower override updates emit inbox + ticket invalidations.
    await database.client`UPDATE kabiro.ticket
      SET follower_overrides = jsonb_set(follower_overrides, ARRAY[${user}::text], to_jsonb(true), true)
      WHERE id = ${ticket}`;
    expect(await waitForEvent(userEvents, (event) => event.scope === "inbox")).toBeDefined();
    expect(
      await waitForEvent(
        userEvents,
        (event) => event.scope === "ticket" && event.resourceId === ticket,
      ),
    ).toBeDefined();
    clear();

    // Personal inbox receipt notifies only that user's inbox.
    await database.client`INSERT INTO kabiro.inbox_receipt(user_id,item_id,seen_event_id,archived)
      VALUES(${user},${`ticket:${ticket}`},'evt-1',false)`;
    expect(await waitForEvent(userEvents, (event) => event.scope === "inbox")).toBeDefined();
    await Bun.sleep(100);
    expect(colleagueEvents.filter((event) => event.scope === "inbox")).toEqual([]);
    clear();

    // Lease-only agent_turn update must not emit invalidations.
    const turn = crypto.randomUUID(),
      owner = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.agent_turn
      (id,command_id,project_id,ticket_id,conversation_id,created_by,input,authority,state,owner_token,owner_expires_at,meta)
      VALUES(${turn},${turn},${project},${ticket},${shared},${user},
        '{"kind":"project-message","text":"Private provider input stays out of sync"}'::jsonb,
        '{"mode":"plan"}'::jsonb,'running',${owner},now()+interval '1 minute',${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb)`;
    expect(await waitForEvent(userEvents, (event) => event.scope === "conversation")).toBeDefined();
    clear();
    await database.client`UPDATE kabiro.agent_turn SET owner_expires_at=now()+interval '2 minutes',updated_at=now() WHERE id=${turn}`;
    await Bun.sleep(100);
    expect(userEvents).toEqual([]);

    // knowledge_page writes emit SSE scope "knowledge" only (never "inbox");
    // knowledge.generation operations also emit scope "knowledge".
    const pageId = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.knowledge_page
      (id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
      VALUES(${pageId},${project},'read-proof','Read Proof','Body','Body',${"a".repeat(40)},${user})`;
    expect(await waitForEvent(userEvents, (event) => event.scope === "knowledge")).toBeDefined();
    await Bun.sleep(100);
    expect(userEvents.filter((event) => event.scope === "inbox")).toEqual([]);
    clear();
    await database.client`UPDATE kabiro.project
      SET knowledge_state = jsonb_build_object(
        'generations', jsonb_build_array(
          jsonb_build_object('id', ${crypto.randomUUID()}::text, 'state', 'running')
        )
      )
      WHERE id = ${project}`;
    expect(await waitForEvent(userEvents, (event) => event.scope === "knowledge")).toBeDefined();
    clear();
    await database.client`UPDATE kabiro.project
      SET setup_state = jsonb_build_object(
        'inspections', jsonb_build_array(
          jsonb_build_object('id', ${crypto.randomUUID()}::text, 'state', 'inspecting')
        )
      )
      WHERE id = ${project}`;
    expect(await waitForEvent(userEvents, (event) => event.scope === "lifecycle")).toBeDefined();
    clear();

    // Deleting an unused project succeeds cleanly without trigger failures.
    await database.client`DELETE FROM kabiro.project WHERE id=${foreign}`;
    await Bun.sleep(100);
    expect(userEvents).toEqual([]);

    // Notifications never leak prompt or source contents.
    const joined = rawPayloads.join("\n");
    expect(joined).not.toContain("Private research prompt");
    expect(joined).not.toContain("technical source");
    expect(joined).not.toContain("Private provider input");

    // Removing project membership immediately stops further notifications.
    await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${project} AND user_id=${user}`;
    await Bun.sleep(150);
    clear();
    await database.client`UPDATE kabiro.ticket SET title='After removal' WHERE id=${ticket}`;
    await Bun.sleep(150);
    expect(userEvents).toEqual([]);

    unsubUser();
    unsubColleague();
    unsubContributor();
  } finally {
    await rawMeta?.unlisten().catch(() => {
      /* Ignore cleanup error during test teardown. */
    });
    await rawListener.end({ timeout: 1 }).catch(() => {
      /* Ignore cleanup error during test teardown. */
    });
    await hub.close();
    await database.client.end();
    await host.dispose();
  }
}, 60_000);

test("bounded planning reads retain history search and subscribe to only the selected Wiki body", async () => {
  const host = await kabiroProcess();
  const database = host.connect(2);
  const user = crypto.randomUUID(),
    project = crypto.randomUUID();
  const active = crypto.randomUUID(),
    removed = crypto.randomUUID(),
    page = crypto.randomUUID(),
    revision = crypto.randomUUID();
  const reference = "ffffff00-0000-4000-8000-000000000000";
  const leadingZero = "00000100-0000-4000-8000-000000000000";
  try {
    await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${user},'Owned bounded proof',${`${user}@read.test`})`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${project},${`reads-${project}`},'Read proof','https://example.invalid/read.git','main','.kabiro/actor-template.json',${user})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${project},${user},'developer',${user})`;
    for (let index = 0; index < 53; index++)
      await database.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by,updated_at)
        VALUES(${index === 0 ? reference : index === 1 ? leadingZero : crypto.randomUUID()},${project},
        ${index === 0 ? "Old invoice history" : `Completed ${index}`},'done',${user},${new Date(index * 1000).toISOString()}::timestamptz)`;
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by)
      VALUES(${active},${project},'Current invoice',${user}),(${removed},${project},'Removed invoice',${user})`;
    await database.client`UPDATE kabiro.ticket SET trashed_at=now(),trashed_by=${user} WHERE id=${removed}`;
    const planning = createPlanningService(database);
    const board = await planning.getProjectBoard(user, project, {
      activeLimit: 3,
      historyLimit: 3,
    });
    expect(board.activeTickets.map((row) => row.id)).toEqual([active]);
    expect(board.historyTickets).toHaveLength(3);
    expect(
      (await planning.listTrashTickets(user, project, 3)).tickets.map((row) => row.id),
    ).toEqual([removed]);
    for (const text of ["TCK-FFFFFF", "TCK-FFFF", "old invoice"])
      expect(
        (await planning.findTickets(user, project, text)).tickets.map((row) => row.id),
      ).toContain(reference);
    expect(
      (await planning.findTickets(user, project, "TCK-000001")).tickets.map((row) => row.id),
    ).toEqual([leadingZero]);
    expect((await planning.findTickets(user, project, "")).tickets).toHaveLength(51);
    const revisions = JSON.stringify([
      {
        id: revision,
        ordinal: 1,
        kind: "generated",
        title: "Invoice",
        body: "Selected page body",
        sourceCommitSha: "a".repeat(40),
        citations: [],
        generationId: null,
        createdBy: user,
        createdAt: new Date().toISOString(),
      },
    ]);
    await database.client`INSERT INTO kabiro.knowledge_page
      (id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
      VALUES(${page},${project},'invoice','Invoice',${revision},'Selected page body','Selected page body',${"a".repeat(40)},${revisions}::jsonb,${user})`;
    const { pages: outline } = await planning.listKnowledgeOutline(user, project);
    expect(outline).toHaveLength(1);
    expect(outline[0]).not.toHaveProperty("currentBody");
    expect(outline[0]).not.toHaveProperty("currentRevision");
    expect(JSON.stringify(outline)).not.toContain("Selected page body");
    const selected = await planning.getKnowledgePage(user, project, page);
    expect(selected?.currentRevision?.body).toBe("Selected page body");
    await database.client`UPDATE kabiro.knowledge_page SET title='Revised invoice',version=version+1 WHERE id=${page}`;
    expect((await planning.listKnowledgeOutline(user, project)).pages[0]?.title).toBe(
      "Revised invoice",
    );
    await database.client`UPDATE kabiro.knowledge_page SET state='archived' WHERE id=${page}`;
    expect((await planning.listKnowledgeOutline(user, project)).pages).toEqual([]);
    expect(await planning.getKnowledgePage(user, project, page)).toBeNull();
  } finally {
    await database.client.end();
    await host.dispose();
  }
}, 60_000);
