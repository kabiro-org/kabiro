import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mentionText } from "#domain/ticket";
import { appendConversationEntry } from "../../apps/kabiro/src/agents/conversations/store";
import { createInboxService } from "../../apps/kabiro/src/planning/inbox/service";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
type Svc = ReturnType<typeof createInboxService>;
type Owned = Awaited<ReturnType<typeof fixture>>;
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);

function makeHelpers(db: Db, svc: Svc, pid: string, owner: string, tid: string) {
  const find = async (u: string, id: string) => (await svc.list(u)).items.find((i) => i.id === id);
  const has = async (u: string, id: string) => Boolean(await find(u, id));
  const rcpt = (
    u: string,
    itemId: string,
    eventId: string,
    action: "read" | "unread" | "archive",
  ) => svc.receipt(u, { itemId, eventId, action });
  const assign = (
    actor: string,
    expectedVersion: number,
    responsibleId: string | null,
    commandId = crypto.randomUUID(),
  ) => svc.responsibility(actor, tid, { commandId, expectedVersion, responsibleId });
  const addUser = async (
    role: "product-contributor" | "developer" | null,
    name: string,
    manage = false,
  ) => {
    const id = crypto.randomUUID();
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},${name},${`${id}@inbox.test`},true)`;
    if (role)
      await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${id},${role},${manage},${owner})`;
    return id;
  };
  const addEntry = (
    convID: string,
    kind: "user-message" | "question" | "answer",
    actorID: string | null,
    body: string,
    payload: Record<string, unknown> = {},
    reply: string | null = null,
  ) =>
    db.client.begin((sql) =>
      appendConversationEntry(sql, convID, {
        kind,
        actor: kind === "question" ? "project-agent" : "user",
        mode: "plan",
        body,
        payload,
        citations: [],
        inReplyToEntryId: reply,
        requirementRevisionId: null,
        ...(actorID ? { createdBy: actorID } : {}),
      }),
    );
  return { find, has, rcpt, assign, addUser, addEntry };
}

async function withInboxBase<F extends { projectID: string; userID: string; ticketID: string }, T>(
  create: (db: Db) => Promise<F>,
  run: (ctx: { db: Db; o: F; svc: Svc; h: ReturnType<typeof makeHelpers> }) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const db = host.connect();
    try {
      const o = await create(db);
      const svc = createInboxService(db);
      return await run({ db, o, svc, h: makeHelpers(db, svc, o.projectID, o.userID, o.ticketID) });
    } finally {
      await db.client.end();
    }
  });
}

const withInbox = <T>(
  run: (ctx: { db: Db; o: Owned; svc: Svc; h: ReturnType<typeof makeHelpers> }) => Promise<T>,
) => withInboxBase((db) => fixture(undefined, undefined, db), run);

const withCandidateInbox = <T>(
  run: (ctx: {
    db: Db;
    o: Awaited<ReturnType<typeof candidateReviewFixture>>;
    svc: Svc;
    h: ReturnType<typeof makeHelpers>;
  }) => Promise<T>,
) => withInboxBase((db) => candidateReviewFixture(undefined, db), run);

async function retainedCodingTurn(
  o: Owned,
  state: "completed" | "failed",
  contextId: string,
  text: string,
  at: Date,
) {
  const id = crypto.randomUUID(),
    promptID = `msg_inbox_${id.replaceAll("-", "")}`;
  const input = JSON.stringify({ kind: "change-prompt", contextId, text });
  const auth = JSON.stringify({ mode: "build", requirementRevisionId: o.revisionID });
  await o.database.client.begin(async (sql) => {
    await sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,outcome_summary,meta,created_at)
      VALUES(${id},${crypto.randomUUID()},${o.projectID},${o.ticketID},${o.changeID},${o.userID},${input}::jsonb,${auth}::jsonb,${state},'Owned retained outcome',${JSON.stringify({ inputDigest: createHash("sha256").update(input).digest("hex") })}::jsonb,${at.toISOString()})`;
    await sql`UPDATE kabiro.agent_turn
      SET coding_session_id=${o.sessionID},coding_prompt_id=${promptID},
        meta=meta || jsonb_build_object('codingPromptText',${text}::text,'codingBootstrap',false,'codingSessionTitle','Owned Inbox context','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text))
      WHERE id=${id} AND change_id=${o.changeID}`;
  });
  return { id, promptID };
}

test("Inbox retains responsibility and personal receipts while deriving current authorized requests and grouped activity", async () => {
  await withInbox(async ({ db, o, svc, h }) => {
    const contrib = await h.addUser("product-contributor", "Product colleague");
    const peer = await h.addUser("developer", "Developer colleague");
    const outsider = await h.addUser(null, "Unrelated person");

    expect((await svc.ticket(o.userID, o.ticketID)).following).toBe(true);
    expect((await svc.ticket(contrib, o.ticketID)).following).toBe(false);
    expect((await svc.people(contrib, o.projectID)).map((p) => p.id).sort()).toEqual(
      [o.userID, contrib, peer].sort(),
    );
    await expect(svc.people(outsider, o.projectID)).rejects.toThrow("Project not found");

    const cmdId = crypto.randomUUID();
    expect(await h.assign(o.userID, 1, contrib, cmdId)).toMatchObject({
      responsibleId: contrib,
      version: 2,
    });
    expect((await svc.ticket(contrib, o.ticketID)).following).toBe(true);
    await h.assign(o.userID, 1, contrib, cmdId);
    await expect(h.assign(o.userID, 1, peer, cmdId)).rejects.toThrow("identity changed");
    expect(
      (
        await db.client<
          { events: unknown[] }[]
        >`SELECT responsibility_events AS events FROM kabiro.ticket WHERE id=${o.ticketID}`
      )[0]?.events,
    ).toHaveLength(1);
    expect(await db.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
    expect((await svc.list(contrib)).items.some((i) => i.id.startsWith("responsibility:"))).toBe(
      true,
    );

    const convID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by) VALUES(${convID},${o.projectID},${o.ticketID},${o.userID})`;
    const q = await h.addEntry(convID, "question", null, "Which customer flow should we support?");
    const reqID = `question:${q.id}`;
    expect(await h.has(contrib, reqID)).toBe(true);
    expect(await h.has(peer, reqID)).toBe(false);
    let req = must(await h.find(contrib, reqID));
    await h.rcpt(contrib, req.id, req.eventId, "read");
    req = must(await h.find(contrib, reqID));
    expect(req).toMatchObject({ needsAction: true, unread: false });
    await expect(h.rcpt(contrib, req.id, req.eventId, "archive")).rejects.toThrow(
      "Resolve this request",
    );
    await h.addEntry(convID, "answer", contrib, "The existing customer flow.", {}, q.id);
    expect(await h.has(contrib, reqID)).toBe(false);
    expect(await h.has(peer, reqID)).toBe(false);

    const tech = await h.addEntry(convID, "question", null, "Which exact source interface?", {
      visibility: "developer",
    });
    const techID = `question:${tech.id}`;
    expect(await h.has(contrib, techID)).toBe(false);
    expect(await h.has(peer, techID)).toBe(true);
    await h.assign(o.userID, (await svc.ticket(o.userID, o.ticketID)).version, peer);
    expect(await h.has(o.userID, techID)).toBe(false);
    expect(await h.has(peer, techID)).toBe(true);
    await h.addEntry(
      convID,
      "answer",
      peer,
      "Use the existing interface.",
      { visibility: "developer" },
      tech.id,
    );

    await svc.follow(contrib, o.ticketID, false);
    await h.addEntry(convID, "user-message", o.userID, "An ordinary update.");
    expect(
      (await svc.list(contrib)).items.filter((i) => i.id.startsWith("conversation:")),
    ).toHaveLength(0);
    const token = mentionText({ id: contrib, name: "Product colleague" });
    await h.addEntry(convID, "user-message", o.userID, `Please inspect this ${token}`);
    await h.addEntry(convID, "user-message", o.userID, `One more detail for ${token}`);
    let disc = must((await svc.list(contrib)).items.find((i) => i.id.startsWith("conversation:")));
    expect(disc).toMatchObject({ needsAction: false, unread: true, updates: 2 });
    await h.rcpt(contrib, disc.id, disc.eventId, "archive");
    expect((await h.find(contrib, disc.id))?.archived).toBe(true);
    await h.addEntry(convID, "user-message", o.userID, `A new reply ${token}`);
    await expect(h.rcpt(contrib, disc.id, disc.eventId, "read")).rejects.toThrow("changed");
    disc = must(await h.find(contrib, disc.id));
    expect(disc).toMatchObject({ unread: true, archived: false, updates: 3 });
    await h.rcpt(contrib, disc.id, disc.eventId, "read");
    expect((await h.find(contrib, disc.id))?.unread).toBe(false);
    expect((await svc.list(outsider)).items).toEqual([]);

    const fbID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,state,commit_sha) VALUES(${fbID},${o.changeID},${contrib},'thread','implemented',${"a".repeat(40)})`;
    expect(await h.has(peer, `recheck:${fbID}`)).toBe(true);
    await db.client`UPDATE kabiro.review_feedback SET state='resolved',version=version+1 WHERE id=${fbID}`;
    expect(await h.has(peer, `recheck:${fbID}`)).toBe(false);

    const privID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${privID},${o.projectID},${contrib})`;
    const privQ = await h.addEntry(privID, "question", null, "Private Project question");
    expect(await h.has(contrib, `question:${privQ.id}`)).toBe(true);
    expect(await h.has(peer, `question:${privQ.id}`)).toBe(false);
    const overview = await svc.list(contrib);
    expect(overview.count).toBe(
      overview.items.filter((i) => i.needsAction || (i.unread && !i.archived)).length,
    );

    const ver = (await svc.ticket(o.userID, o.ticketID)).version;
    expect(
      (await Promise.allSettled([peer, contrib].map((id) => h.assign(o.userID, ver, id)))).filter(
        (r) => r.status === "fulfilled",
      ),
    ).toHaveLength(1);
    await expect(
      h.assign(o.userID, (await svc.ticket(o.userID, o.ticketID)).version, outsider),
    ).rejects.toThrow("active member");
    await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${o.projectID} AND user_id=${contrib}`;
    expect((await svc.list(contrib)).items).toEqual([]);
    await expect(h.rcpt(contrib, disc.id, disc.eventId, "read")).rejects.toThrow("changed");
    await db.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${peer}`;
    await expect(svc.list(peer)).rejects.toThrow("disabled");
  });
}, 120_000);

test("Delivery, review supersession and blocked Inputs use the actual decision categories and independent management right", async () => {
  await withCandidateInbox(async ({ db, o, h }) => {
    await db.client`UPDATE kabiro.candidate_review SET state='passed',result=${JSON.stringify({ summary: "Exact candidate inspected." })}::jsonb,completed_at=now() WHERE id=${o.reviewID}`;
    const taskID = `delivery:${o.reviewID}`;
    expect(await h.has(o.userID, taskID)).toBe(true);
    const fbID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,state,commit_sha) VALUES(${fbID},${o.changeID},${o.userID},'thread','open',${o.commit})`;
    expect(await h.has(o.userID, taskID)).toBe(false);
    await db.client`UPDATE kabiro.review_feedback SET state='resolved',version=version+1 WHERE id=${fbID}`;
    expect(await h.has(o.userID, taskID)).toBe(true);
    await db.client`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,ordinal,supersedes_id)
      VALUES(${crypto.randomUUID()},${o.verificationID},${o.changeID},${o.commit},${"a".repeat(40)},${o.userID},2,${o.reviewID})`;
    expect(await h.has(o.userID, taskID)).toBe(false);

    const mgrID = await h.addUser("product-contributor", "Contributor with management", true);
    const hookID = crypto.randomUUID(),
      policyID = crypto.randomUUID(),
      incID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.monitoring_hook(id,project_id,name,version,enabled,secret_digest,policy_id,delegated_by,instructions)
      VALUES(${hookID},${o.projectID},'Owned Input',1,false,${"c".repeat(64)},${policyID},${mgrID},'Clarify the received product request.')`;
    await db.client`INSERT INTO kabiro.monitoring_incident(id,hook_id,project_id,policy_id,hook_version,fingerprint,title,state,reason,meta)
      VALUES(${incID},${hookID},${o.projectID},${policyID},1,${"d".repeat(64)},'Owned request','blocked','Connected source needs authorization.',${JSON.stringify({ payloadDigest: "e".repeat(64), context: "Retained request" })}::jsonb)`;
    expect(await h.find(mgrID, `input:${incID}`)).toMatchObject({
      target: "inputs",
      needsAction: false,
      ticketId: null,
    });
    expect(await h.has(o.userID, `input:${incID}`)).toBe(false);
    await db.client`UPDATE kabiro.monitoring_incident SET state='prepared' WHERE id=${incID}`;
    expect(await h.has(mgrID, `input:${incID}`)).toBe(false);
  });
}, 120_000);

test("a stored provider failure reaches the Inbox in plain words", async () => {
  await withInbox(async ({ db, o, h }) => {
    await db.client`UPDATE kabiro.change SET state='failed',failure='rate_limit_exceeded: Your requests to gpt-5.6-terra in swedencentral have exceeded token rate limit.' WHERE id=${o.changeID}`;
    const item = await h.find(o.userID, `change:${o.changeID}`);
    expect(item?.preview).toContain("limiting requests");
    expect(item?.preview).not.toContain("rate_limit_exceeded");
  });
});

test("responsibility CAS, retries and history share the owned transaction, including rollback on a rejected event", async () => {
  await withInbox(async ({ db, o, svc, h }) => {
    const peer = await h.addUser("developer", "Owned recipient");
    const cmdId = crypto.randomUUID();
    const sim = await Promise.all([
      h.assign(o.userID, 1, peer, cmdId),
      h.assign(o.userID, 1, peer, cmdId),
    ]);
    expect(sim.map((v) => v.version)).toEqual([2, 2]);
    const events = async () =>
      (
        await db.client<{ events: Array<{ id: string }> }[]>`
          SELECT responsibility_events AS events FROM kabiro.ticket WHERE id=${o.ticketID}`
      )[0]?.events ?? [];
    const history = await events();
    expect(history).toHaveLength(1);
    await expect(h.assign(o.userID, 2, peer, cmdId)).rejects.toThrow("identity changed");
    await expect(h.assign(o.userID, 1, null, cmdId)).rejects.toThrow("identity changed");
    await expect(h.assign(peer, 1, peer, cmdId)).rejects.toThrow("identity changed");
    await expect(h.assign(o.userID, 1, peer)).rejects.toThrow("Responsibility changed");
    await svc.follow(peer, o.ticketID, false);

    await db.client`CREATE FUNCTION kabiro.reject_owned_inbox_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned Inbox event rejected'; END $$`;
    await db.client`CREATE TRIGGER reject_owned_inbox_event BEFORE UPDATE ON kabiro.ticket FOR EACH ROW EXECUTE FUNCTION kabiro.reject_owned_inbox_event()`;
    await expect(h.assign(o.userID, 2, o.userID)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "Owned Inbox event rejected" }),
    });
    expect(await svc.ticket(peer, o.ticketID)).toMatchObject({
      responsibleId: peer,
      version: 2,
      following: false,
    });
    expect(await events()).toEqual(history);
    await db.client`DROP TRIGGER reject_owned_inbox_event ON kabiro.ticket`;
    await db.client`DROP FUNCTION kabiro.reject_owned_inbox_event()`;
    expect(await h.assign(o.userID, 2, null)).toMatchObject({ responsibleId: null, version: 3 });
    expect(await h.assign(o.userID, 1, peer, cmdId)).toMatchObject({
      responsibleId: null,
      version: 3,
    });
    expect((await svc.ticket(peer, o.ticketID)).following).toBe(false);
    expect((await events()).filter((event) => event.id === cmdId)).toEqual(history);
    expect(await events()).toHaveLength(2);
    expect(await db.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);

    await db.client`UPDATE kabiro.ticket SET trashed_at=now(),trashed_by=${o.userID} WHERE id=${o.ticketID}`;
    await expect(svc.ticket(peer, o.ticketID)).rejects.toThrow("Ticket not found");
    await expect(svc.follow(peer, o.ticketID, true)).rejects.toThrow("Ticket not found");
    await expect(h.assign(o.userID, 1, peer, cmdId)).rejects.toThrow("Ticket not found");
    expect((await svc.list(peer)).items).toEqual([]);
  });
}, 120_000);

test("Inbox groups exact conversation, Coding and review targets without exposing developer or private Project histories", async () => {
  await withInbox(async ({ db, o, svc, h }) => {
    const contrib = await h.addUser("product-contributor", "product-contributor");
    const peer = await h.addUser("developer", "developer");
    const admin = await h.addUser(null, "System manager");
    await db.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${admin}`;
    expect((await svc.people(admin, o.projectID)).some((p) => p.id === admin)).toBe(false);
    await expect(h.assign(admin, 1, admin)).rejects.toThrow("active member");
    await svc.follow(contrib, o.ticketID, false);
    await svc.follow(peer, o.ticketID, true);

    const convID = crypto.randomUUID(),
      ctxA = crypto.randomUUID(),
      ctxB = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by) VALUES(${convID},${o.projectID},${o.ticketID},${o.userID})`;
    const add = (
      kind: "question" | "user-message",
      body: string,
      payload: Record<string, unknown>,
      id = convID,
    ) => h.addEntry(id, kind, kind === "user-message" ? o.userID : null, body, payload);
    const qA = await add("question", "Question in A", { contextId: ctxA });
    const qB = await add("question", "Question in B", { contextId: ctxB });
    const orig = await add("question", "Original question", {});
    for (const q of [qA, qB, orig])
      expect(await h.find(peer, `question:${q.id}`)).toMatchObject({
        eventId: q.id,
        target: "conversation",
        targetId: q.id,
        contextId: q.id === orig.id ? null : q.id === qA.id ? ctxA : ctxB,
        needsAction: true,
      });
    const repA = await add("question", "Current A question", { contextId: ctxA });
    const qs = (await svc.list(peer)).items.filter((i) => i.needsAction);
    expect(qs.some((i) => i.id === `question:${qA.id}`)).toBe(false);
    expect(qs.map((i) => i.eventId).sort()).toEqual([repA.id, qB.id, orig.id].sort());

    const token = mentionText({ id: contrib, name: "Contributor" });
    await add("user-message", `Hidden developer mention ${token}`, {
      contextId: ctxB,
      visibility: "developer",
    });
    await add("user-message", `Literal mention \`${token}\``, { contextId: ctxB });
    expect((await svc.list(contrib)).items.filter((i) => i.id.startsWith("conversation:"))).toEqual(
      [],
    );
    await add("user-message", `First public mention ${token}`, { contextId: ctxA });
    const latest = await add("user-message", `Second public mention ${token}`, { contextId: ctxA });
    const actID = `conversation:${convID}:${ctxA}`;
    expect(await h.find(contrib, actID)).toMatchObject({
      eventId: latest.id,
      targetId: latest.id,
      contextId: ctxA,
      updates: 2,
      needsAction: false,
    });
    const beforeRcpt = await db.client`SELECT * FROM kabiro.conversation_entry ORDER BY id`;
    await h.rcpt(contrib, actID, latest.id, "archive");
    await h.rcpt(contrib, actID, latest.id, "unread");
    expect(await h.find(contrib, actID)).toMatchObject({ unread: true, archived: false });
    expect((await h.find(peer, actID))?.unread).toBe(true);
    expect(await db.client`SELECT * FROM kabiro.conversation_entry ORDER BY id`).toEqual(
      beforeRcpt,
    );

    const first = await retainedCodingTurn(
      o,
      "completed",
      ctxA,
      `Coding mention ${token}`,
      new Date(1000),
    );
    const last = await retainedCodingTurn(
      o,
      "completed",
      ctxA,
      `Latest Coding mention ${token}`,
      new Date(2000),
    );
    const other = await retainedCodingTurn(
      o,
      "completed",
      ctxB,
      "Separate Coding context",
      new Date(3000),
    );
    const codingID = `coding:${o.changeID}:${ctxA}`;
    expect(await h.find(peer, codingID)).toMatchObject({
      eventId: last.id,
      target: "coding",
      targetId: last.promptID,
      contextId: ctxA,
      updates: 2,
    });
    expect(await h.find(peer, `coding:${o.changeID}:${ctxB}`)).toMatchObject({
      eventId: other.id,
      targetId: other.promptID,
      contextId: ctxB,
      updates: 1,
    });
    expect((await svc.list(contrib)).items.some((i) => i.id.startsWith("coding:"))).toBe(false);
    expect((await svc.list(o.userID)).items.some((i) => i.id.startsWith("coding:"))).toBe(false);
    await h.rcpt(peer, codingID, last.id, "read");
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE id IN (${first.id},${last.id},${other.id})`,
    ).toHaveLength(3);

    const fbID = crypto.randomUUID(),
      msgA = crypto.randomUUID(),
      msgB = crypto.randomUUID();
    const fbMessages = [
      {
        id: msgA,
        authorId: o.userID,
        body: `First feedback ${token}`,
        createdAt: new Date(1000).toISOString(),
      },
      {
        id: msgB,
        authorId: o.userID,
        body: `Latest feedback ${token}`,
        createdAt: new Date(2000).toISOString(),
      },
    ];
    await db.client`INSERT INTO kabiro.review_feedback(id,change_id,author_id,kind,state,commit_sha,messages) VALUES(${fbID},${o.changeID},${contrib},'thread','implemented',${"a".repeat(40)},${JSON.stringify(fbMessages)}::jsonb)`;
    expect(await h.find(contrib, `feedback:${fbID}`)).toMatchObject({
      eventId: msgB,
      target: "review",
      targetId: fbID,
      contextId: null,
      updates: 2,
    });
    await h.assign(o.userID, 1, contrib);
    expect(await h.find(contrib, `recheck:${fbID}`)).toMatchObject({
      target: "review",
      targetId: fbID,
      eventId: `${fbID}:1`,
      needsAction: true,
    });
    expect(await h.has(peer, `recheck:${fbID}`)).toBe(false);

    const privID = crypto.randomUUID(),
      privTurn = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${privID},${o.projectID},${contrib})`;
    const privQ = await add("question", "Private question", {}, privID);
    await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,conversation_id,created_by,input,authority,state,meta)
      VALUES(${privTurn},${crypto.randomUUID()},${o.projectID},${privID},${contrib},'{"kind":"project-message"}','{"mode":"plan"}','failed',${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb)`;
    for (const viewer of [peer, admin, o.userID])
      expect(
        (await svc.list(viewer)).items.some(
          (i) => i.eventId === privQ.id || i.eventId === privTurn,
        ),
      ).toBe(false);
    expect(
      (await svc.list(contrib)).items
        .filter((i) => i.ticketId === null)
        .map((i) => i.eventId)
        .sort(),
    ).toEqual([privQ.id, privTurn].sort());
    const snap = await db.client`SELECT * FROM kabiro.agent_turn ORDER BY id`;
    await svc.list(admin);
    await svc.list(contrib);
    expect(await db.client`SELECT * FROM kabiro.agent_turn ORDER BY id`).toEqual(snap);
    await db.client`UPDATE kabiro.account_access SET directory_disabled_at=now() WHERE user_id=${contrib}`;
    expect((await svc.people(peer, o.projectID)).some((p) => p.id === contrib)).toBe(false);
    expect(await h.has(peer, `recheck:${fbID}`)).toBe(true);
    await expect(svc.list(contrib)).rejects.toThrow("disabled");
  });
}, 120_000);

test("technical-design and failed Coding attention follows current revisions, pauses and retained terminal history", async () => {
  await withInbox(async ({ db, o, svc, h }) => {
    const tid = crypto.randomUUID(),
      revID = crypto.randomUUID(),
      desID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by) VALUES(${tid},${o.projectID},'Owned design attention','ready',${o.userID})`;
    await db.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
      SELECT ${revID},${tid},'requirement',1,canonical_content,content_digest,created_by FROM kabiro.ticket_revision WHERE id=${o.revisionID} AND kind='requirement'`;
    const design = async (id: string, ordinal: number, basis: string, prev: string | null) => {
      const content = `Owned design ${ordinal}`;
      await db.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,requirement_revision_id,previous_revision_id,ordinal,canonical_content,content_digest,meta,created_by,author_kind)
        VALUES(${id},${tid},'technical_design',${basis},${prev},${ordinal},${content},${createHash("sha256").update(content).digest("hex")},${JSON.stringify({ sourceCommit: "a".repeat(40), citations: [], diagramRenders: [], rendererVersion: "owned-inbox-test" })}::jsonb,${o.userID},'human')`;
    };
    await design(desID, 1, revID, null);
    expect(await h.find(o.userID, `design:${desID}`)).toMatchObject({
      eventId: desID,
      ticketId: tid,
      target: "ticket",
      targetId: null,
      contextId: null,
      needsAction: true,
    });
    const d2 = crypto.randomUUID();
    await design(d2, 2, revID, desID);
    expect(await h.has(o.userID, `design:${desID}`)).toBe(false);
    expect(await h.has(o.userID, `design:${d2}`)).toBe(true);
    const rev2 = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
      SELECT ${rev2},ticket_id,'requirement',2,canonical_content,content_digest,created_by FROM kabiro.ticket_revision WHERE id=${revID} AND kind='requirement'`;
    expect(await h.has(o.userID, `design:${d2}`)).toBe(false);
    const d3 = crypto.randomUUID();
    await design(d3, 3, rev2, d2);
    expect(await h.has(o.userID, `design:${d3}`)).toBe(true);
    const convID = crypto.randomUUID(),
      planID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by) VALUES(${convID},${o.projectID},${tid},${o.userID})`;
    await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,conversation_id,created_by,input,authority,state,meta)
      VALUES(${planID},${crypto.randomUUID()},${o.projectID},${tid},${convID},${o.userID},'{"kind":"project-message","intent":"technical-planning"}','{"mode":"plan"}','pending',${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb)`;
    expect(await h.has(o.userID, `design:${d3}`)).toBe(false);
    await db.client`UPDATE kabiro.agent_turn SET state='stopped' WHERE id=${planID}`;
    expect(await h.has(o.userID, `design:${d3}`)).toBe(true);
    await db.client`UPDATE kabiro.ticket
      SET approved_requirement_revision_id=${rev2},approved_technical_design_revision_id=${d3},requirement_approved_by=${o.userID},requirement_approved_at=now()
      WHERE id=${tid}`;
    expect(await h.has(o.userID, `design:${d3}`)).toBe(false);
    expect(
      await db.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${tid} AND kind='technical_design'`,
    ).toHaveLength(3);

    const ctx = crypto.randomUUID();
    const fail = await retainedCodingTurn(
      o,
      "failed",
      ctx,
      "Owned failed Coding input",
      new Date(1000),
    );
    expect(await h.find(o.userID, `turn:${fail.id}`)).toMatchObject({
      eventId: fail.id,
      target: "conversation",
      targetId: null,
      contextId: ctx,
      needsAction: true,
    });
    const readTurn = async () =>
      (
        await db.client`SELECT id,command_id,project_id,ticket_id,conversation_id,change_id,created_by,input,authority,state,outcome_summary,meta FROM kabiro.agent_turn WHERE id=${fail.id}`
      )[0];
    const history = await readTurn();
    await db.client`UPDATE kabiro.ticket SET state='done' WHERE id=${o.ticketID}`;
    expect(
      (await svc.list(o.userID)).items.some((i) => i.needsAction && i.ticketId === o.ticketID),
    ).toBe(false);
    await db.client`UPDATE kabiro.ticket SET state='inbox' WHERE id=${o.ticketID}`;
    await retainedCodingTurn(o, "completed", ctx, "Owned replacement", new Date(2000));
    expect(await h.has(o.userID, `turn:${fail.id}`)).toBe(false);
    expect(await readTurn()).toEqual(history);
  });
}, 120_000);

test("review and Verification retain exact candidate selection", async () => {
  await withCandidateInbox(async ({ db, o, h }) => {
    const peer = await h.addUser("developer", "developer");
    const contrib = await h.addUser("product-contributor", "product-contributor");
    await db.client`UPDATE kabiro.candidate_review SET state='incomplete',result='{"summary":"Owned incomplete review"}',completed_at=now() WHERE id=${o.reviewID}`;
    const revID = `review:${o.reviewID}`,
      chkID = `verification:${o.verificationID}`;
    expect(await h.find(contrib, revID)).toMatchObject({
      eventId: o.reviewID,
      target: "ticket",
      preview: "Owned incomplete review",
      needsAction: true,
    });
    await db.client`UPDATE kabiro.verification SET state='failed',summary='Owned failed Verification',meta=meta||jsonb_build_object('repairPromptedAt',now()::text) WHERE id=${o.verificationID}`;
    expect(await h.find(peer, chkID)).toMatchObject({
      eventId: o.verificationID,
      target: "ticket",
      preview: "Owned failed Verification",
      needsAction: true,
    });
    expect(await h.has(contrib, chkID)).toBe(false);
    const revHist = await db.client`SELECT * FROM kabiro.candidate_review WHERE id=${o.reviewID}`;
    const newer = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,ordinal,supersedes_id,state)
      VALUES(${newer},${o.verificationID},${o.changeID},${o.commit},${"a".repeat(40)},${o.userID},2,${o.reviewID},'incomplete')`;
    expect(await h.has(peer, revID)).toBe(false);
    expect(await h.has(peer, `review:${newer}`)).toBe(true);
    await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,created_by,state,created_at)
      VALUES(${crypto.randomUUID()},${o.changeID},${"e".repeat(40)},1,${o.userID},'pending',${new Date(Date.now() + 1000).toISOString()})`;
    expect(await h.has(peer, chkID)).toBe(false);
    await db.client`UPDATE kabiro.change SET head_sha=${"e".repeat(40)} WHERE id=${o.changeID}`;
    expect(await h.has(peer, `review:${newer}`)).toBe(false);
    expect(await db.client`SELECT * FROM kabiro.candidate_review WHERE id=${o.reviewID}`).toEqual(
      revHist,
    );
  });
}, 120_000);
