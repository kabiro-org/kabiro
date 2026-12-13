import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { type SkillContent, skillRevisionInput } from "#domain/skills-and-mcp";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  appendConversationEntry,
  ensureConversationIn,
} from "../../apps/kabiro/src/agents/conversations/store";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { requirementsInterviewSkill } from "../../apps/kabiro/src/agents/skills/reviewed";
import type { ServerResult } from "../../apps/kabiro/src/platform/server-functions/result";
import {
  fixture as buildFixture,
  buildModelID,
  disableStarterSkillsIn,
} from "../fixtures/change-agent-turns";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import {
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const admin = "01994a7d-0000-7000-8000-000000000001";
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

const providerRequest = z
  .object({
    stream: z.boolean().optional(),
    model: z.string(),
    messages: z.array(z.object({ role: z.string(), content: z.unknown() }).passthrough()),
    tools: z
      .array(z.object({ function: z.object({ name: z.string() }).passthrough() }).passthrough())
      .optional(),
  })
  .passthrough();

const libs = new WeakMap<object, Map<string, string>>();
async function saveSys(
  skills: ReturnType<typeof createSkillController>,
  revisionId: string,
  expectedRevision: number,
  content: SkillContent,
  actor = admin,
) {
  const m = libs.get(skills) ?? new Map<string, string>();
  libs.set(skills, m);
  const libraryId = m.get(content.key) ?? uid();
  m.set(content.key, libraryId);
  await skills.library.save(
    { libraryId, revisionId, expectedRevision, content, scope: "system" },
    actor,
  );
  return skills.library.inspect(revisionId, actor);
}

async function reqSkill(
  skills: ReturnType<typeof createSkillController>,
  revisionId: string,
  role: "planning" | "build",
) {
  const entry = must(
    (await skills.getLibrary(admin)).entries.find((e) => e.current.id === revisionId),
    "Owned Skill",
  );
  await skills.chooseLibrary(
    { libraryId: entry.id, scope: "system", role, state: "required" },
    admin,
  );
}

async function admitPlanTurn(
  db: Db,
  projectId: string,
  userId: string,
  ticketId: string | null,
  text: string,
  opts: {
    modelId: string;
    skillRevisionIds?: string[];
    resolveSkills?: ReturnType<typeof createSkillController>;
    recordUserMessage?: boolean;
  },
) {
  const conv = await db.client.begin((sql) =>
    ensureConversationIn(sql, projectId, ticketId ?? undefined, userId),
  );
  const turns = createAgentTurnStore(db);
  const { turn } = await db.client.begin(async (sql) =>
    turns.admitIn(
      sql,
      {
        kind: "project-message",
        commandId: uid(),
        projectId,
        createdBy: userId,
        ticketId,
        conversationId: conv.id,
        text,
      },
      {
        mode: "plan",
        modelId: opts.modelId,
        conversationVersion: conv.version,
        skillRevisionIds: opts.resolveSkills
          ? await opts.resolveSkills.resolve("planning", sql, {
              projectID: projectId,
              userID: userId,
            })
          : (opts.skillRevisionIds ?? []),
      },
      opts.recordUserMessage
        ? (tx, rec) =>
            appendConversationEntry(tx, conv.id, {
              kind: "user-message",
              actor: "user",
              mode: "plan",
              body: rec.command.kind === "project-message" ? rec.command.text : "",
              payload: { commandId: rec.commandId, turnId: rec.id },
              citations: [],
              inReplyToEntryId: null,
              requirementRevisionId: null,
              createdBy: userId,
            }).then(() => {})
        : async () => {},
    ),
  );
  return { conv, turns, turn };
}

async function createSkillFixture(live = false) {
  const init = {
    baseURL: process.env["KABIRO_MODEL_BASE_URL"],
    apiKey: process.env["KABIRO_MODEL_API_KEY"],
    modelID: live ? process.env["KABIRO_PROJECT_AGENT_MODEL"] : "controlled-skill-planning",
  };
  if (!init.modelID || (live && (!init.baseURL || !init.apiKey)))
    throw new Error("Genuine Skill planning requires the configured Kabiro model");
  const obs: Array<{
    model: string;
    instructions: boolean;
    reference: boolean;
    replacement: boolean;
    tools: string[];
  }> = [];
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions")
        return new Response(null, { status: 404 });
      const raw: unknown = await request.json();
      const body = providerRequest.parse(raw);
      const msgs = JSON.stringify(body.messages);
      const o = {
        model: body.model,
        instructions: msgs.includes(
          requirementsInterviewSkill.instructions.replaceAll("\n", "\\n"),
        ),
        reference: msgs.includes(
          requirementsInterviewSkill.references
            .map((r) => r.body)
            .join("\n")
            .replaceAll("\n", "\\n"),
        ),
        replacement: msgs.includes("Replacement content must not reach this admitted turn"),
        tools: (body.tools ?? []).map((t) => t.function.name),
      };
      obs.push(o);
      if (live)
        return fetch(`${init.baseURL?.replace(/\/$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${init.apiKey}` },
          body: JSON.stringify(raw),
          redirect: "error",
          signal: AbortSignal.timeout(90_000),
        });
      const skillName = msgs.match(/kabiro-[a-f0-9-]{36}/)?.[0];
      const toolCall =
        skillName && (!o.instructions || !o.reference)
          ? {
              id: `call_${o.instructions ? "read" : "load"}`,
              type: "function",
              function: {
                name: o.instructions ? "skill_read" : "skill",
                arguments: JSON.stringify(
                  o.instructions
                    ? { skillName, path: "references/decision-checklist.md" }
                    : { name: skillName },
                ),
              },
            }
          : undefined;
      const content = JSON.stringify({
        output: {
          kind: "answer",
          message: "A decision checklist was loaded for planning.",
          citations: [],
        },
      });
      const common = { id: "chatcmpl-approved-skill", created: 1, model: body.model };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      const finish_reason = toolCall ? "tool_calls" : "stop";
      if (!body.stream)
        return Response.json({
          ...common,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: toolCall ? null : content,
                ...(toolCall ? { tool_calls: [toolCall] } : {}),
              },
              finish_reason,
            },
          ],
          usage,
        });
      const sse = (chunk: object) =>
        `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", ...chunk })}\n\n`;
      const delta = {
        role: "assistant",
        ...(toolCall ? { tool_calls: [{ index: 0, ...toolCall }] } : { content }),
      };
      return new Response(
        `${sse({ choices: [{ index: 0, delta, finish_reason: null }] })}${sse({ choices: [{ index: 0, delta: {}, finish_reason }], usage })}data: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const env = {
    KABIRO_PLANNING_MODEL_BASE_URL: "",
    KABIRO_PLANNING_MODEL_API_KEY: "",
    KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
    KABIRO_MODEL_API_KEY: "owned-skill-provider-capability",
    KABIRO_PROJECT_AGENT_MODEL: init.modelID,
  };
  const prev = Object.keys(env).map((k) => [k, process.env[k]] as const);
  const proc = await kabiroProcess(undefined, { KABIRO_PROJECT_AGENT_MODEL: init.modelID });
  const db = proc.connect();
  const dispose = async () => {
    for (const [k, v] of prev)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    await provider.stop(true);
    await db.client.end();
    await proc.dispose();
  };
  try {
    await proc.start();
    Object.assign(process.env, env);
    const [u, pid] = [uid(), uid()];
    await db.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${u},'Owned Skill Developer',${`skills-${u}@kabiro.local`},true)`;
    await seedProjectGraph(db.client, {
      existingUserId: admin,
      projectId: pid,
      projectSlug: `skills-${pid.slice(0, 8)}`,
      projectName: "Owned Skill Project",
      repositoryUrl: "https://example.invalid/skill.git",
      membership: false,
    });
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${pid},${u},'developer',${admin})`;
    await db.client.begin((sql) => disableStarterSkillsIn(sql, u, pid, db));
    const sysCookie = await proc.signIn();
    await db.client`INSERT INTO auth.account(id,account_id,provider_id,user_id,password)
      SELECT ${uid()},${u},'credential',${u},password FROM auth.account WHERE user_id=${admin} AND provider_id='credential'`;
    const login = await fetch(`${proc.base}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: proc.base, "content-type": "application/json" },
      body: JSON.stringify({
        email: `skills-${u}@kabiro.local`,
        password: "owned-process-password-not-a-secret",
      }),
    });
    if (!login.ok) throw new Error("Owned Skill Developer could not sign in");
    const devCookie = login.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const cmd = async (name: string, args: unknown[], actor: "system" | "developer" = "system") =>
      must(
        await decodeResponse<ServerResult<unknown>>(
          await fetch(
            await kabiroFunctionRequest(proc.base, name, args, {
              cookie: actor === "system" ? sysCookie : devCookie,
            }),
          ),
        ),
        "Owned Skill function result",
      );
    return {
      db,
      u,
      pid,
      obs,
      cmd,
      skills: createSkillController(db),
      agent: createProjectAgentController(db),
      loaded: async (turnId: string | null) =>
        (
          await db.client<
            Array<{ ids: string[] }>
          >`SELECT COALESCE(meta->'loadedSkillRevisionIds', '[]'::jsonb) AS ids FROM kabiro.agent_turn WHERE id=${turnId}`
        )[0]?.ids,
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

const withSkillFixture = <T>(
  run: (o: Awaited<ReturnType<typeof createSkillFixture>>) => Promise<T>,
  live = false,
) => withOwnedResource(() => createSkillFixture(live), run);

describe("skill library", () => {
  test(
    "product authors keep a private cross-Project library; managers share exact copies and choices inherit",
    () =>
      withOwnedResource(kabiroProcess, async (proc) => {
        const database = proc.connect();
        const [author, collaborator, project, secondProject] = [uid(), uid(), uid(), uid()];
        try {
          await proc.start();
          for (const [id, name] of [
            [author, "Product author"],
            [collaborator, "Product collaborator"],
          ] as const)
            await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES (${id},${name},${`${id}@kabiro.local`},true)`;
          for (const id of [project, secondProject]) {
            await seedProjectGraph(database.client, {
              existingUserId: admin,
              projectId: id,
              projectSlug: `skills-${id}`,
              projectName: "Skill library proof",
              repositoryUrl: "https://example.invalid/owned.git",
              membership: false,
            });
            for (const user of [author, collaborator])
              await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
              VALUES (${id},${user},'product-contributor',${user === collaborator},${admin})`;
          }
          const skills = createSkillController(database);
          const resolvePlan = (projectID: string) =>
            database.client.begin((sql) =>
              skills.resolve("planning", sql, { projectID, userID: author }),
            );
          const choosePlan = (
            actor: string,
            opts: {
              libraryId: string;
              scope: "personal" | "project";
              state: "enable" | "disable" | "inherit" | "required";
            },
          ) =>
            skills.chooseLibrary({ ...opts, projectId: project, role: "planning" }, actor, project);

          expect((await skills.getLibrary(author, project)).entries).toHaveLength(7);
          expect(await resolvePlan(project)).toHaveLength(2);
          const [libraryId, revisionId] = [uid(), uid()];
          const content: SkillContent = {
            key: "corporate-design",
            name: "Corporate design",
            description: "Use for our interfaces",
            instructions: "Use our blue and generous spacing.",
            roles: ["planning", "build"],
            references: [],
          };
          const save = { libraryId, revisionId, expectedRevision: 0, scope: "personal", content };
          await skills.library.save(save, author);
          await skills.library.save(save, author);
          expect(
            (await skills.getLibrary(author, secondProject)).entries.some(
              (e) => e.id === libraryId,
            ),
          ).toBe(true);
          expect(
            (await skills.getLibrary(collaborator, project)).entries.some(
              (e) => e.id === libraryId,
            ),
          ).toBe(false);
          await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
            "not found",
          );
          await expect(
            skills.library.save({ ...save, revisionId: uid() }, collaborator),
          ).rejects.toThrow("not found");
          await expect(
            skills.library.save(
              {
                ...save,
                libraryId: uid(),
                revisionId: uid(),
                scope: "project",
                projectId: project,
              },
              author,
            ),
          ).rejects.toThrow("manager");

          await choosePlan(author, { libraryId, scope: "personal", state: "enable" });
          expect(await resolvePlan(project)).toContain(revisionId);
          expect(await resolvePlan(secondProject)).not.toContain(revisionId);

          await admitPlanTurn(database, project, author, null, "Use our corporate guidance.", {
            modelId: "controlled",
            skillRevisionIds: [revisionId],
          });
          await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
            "not found",
          );

          const ticketId = uid();
          await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by)
          VALUES (${ticketId},${project},'Shared Skill proof','Inspect exact shared guidance.',${author})`;
          await admitPlanTurn(
            database,
            project,
            author,
            ticketId,
            "Use the exact guidance for this shared Ticket.",
            { modelId: "controlled", skillRevisionIds: [revisionId] },
          );
          expect(
            (await skills.library.inspect(revisionId, collaborator, project)).content.instructions,
          ).toBe(content.instructions);

          const [sharedLibraryId, sharedRevisionId] = [uid(), uid()];
          await skills.library.save(
            {
              libraryId: sharedLibraryId,
              revisionId: sharedRevisionId,
              expectedRevision: 0,
              scope: "project",
              projectId: project,
              content,
            },
            collaborator,
          );
          const sharedRevision = must(
            (await skills.getLibrary(collaborator, project)).entries.find(
              (e) => e.id === sharedLibraryId,
            ),
            "shared entry",
          ).current;
          const nextRevision = uid();
          await skills.library.save(
            {
              ...save,
              revisionId: nextRevision,
              expectedRevision: 1,
              content: { ...content, instructions: "Use red instead." },
            },
            author,
          );
          expect(
            (await skills.library.inspect(sharedRevision.id, collaborator, project)).content
              .instructions,
          ).toBe(content.instructions);
          expect(
            (await skills.getLibrary(collaborator, project)).entries.some(
              (e) => e.id === libraryId,
            ),
          ).toBe(false);
          await expect(skills.library.inspect(nextRevision, collaborator, project)).rejects.toThrow(
            "not found",
          );
          expect(await resolvePlan(project)).toContain(nextRevision);

          await choosePlan(collaborator, {
            libraryId: sharedLibraryId,
            scope: "project",
            state: "required",
          });
          await expect(
            choosePlan(author, { libraryId: sharedLibraryId, scope: "personal", state: "disable" }),
          ).rejects.toThrow("required");
          await choosePlan(author, { libraryId, scope: "personal", state: "inherit" });
          const effective = await resolvePlan(project);
          expect(effective).toContain(sharedRevision.id);
          expect(effective).not.toContain(revisionId);
          expect(effective).not.toContain(nextRevision);
          expect(
            (await skills.getLibrary(collaborator, project)).entries.some(
              (e) => e.current.id === nextRevision,
            ),
          ).toBe(false);
        } finally {
          await database.client.end();
        }
      }),
    120_000,
  );
});

describe("skill planning", () => {
  test(
    "System publication is immutable, idempotent and role-scoped; Plan really loads the admitted revision",
    () =>
      withSkillFixture(async (o) => {
        const id = uid();
        const pub = {
          libraryId: uid(),
          scope: "system",
          revisionId: id,
          expectedRevision: 0,
          content: requirementsInterviewSkill,
        };
        expect(
          await o.cmd("saveSkill", [
            { ...pub, content: { ...requirementsInterviewSkill, scripts: ["run.sh"] } },
          ]),
        ).toMatchObject({ ok: false, status: 400 });
        expect(await o.cmd("saveSkill", [pub])).toMatchObject({ ok: true });
        expect(await o.cmd("saveSkill", [pub])).toMatchObject({ ok: true });
        expect(
          await o.cmd("saveSkill", [
            { ...pub, content: { ...requirementsInterviewSkill, name: "Different input" } },
          ]),
        ).toMatchObject({ ok: false, status: 409 });
        await expect(
          o.skills.library.save({ ...pub, libraryId: uid(), revisionId: uid() }, o.u),
        ).rejects.toMatchObject({ code: "forbidden" });
        const choice = {
          libraryId: pub.libraryId,
          scope: "system",
          role: "planning",
          state: "required",
        };
        await expect(
          o.skills.chooseLibrary({ ...choice, role: "build" }, admin),
        ).rejects.toMatchObject({ code: "conflict" });
        await expect(o.skills.chooseLibrary(choice, o.u)).rejects.toMatchObject({
          code: "forbidden",
        });
        expect(await o.cmd("saveSkillChoice", [choice])).toMatchObject({ ok: true });

        const cmdID = uid();
        await o.agent.message(
          o.pid,
          undefined,
          "Investigate which decisions remain for a product change, without drafting a requirement yet.",
          o.u,
          cmdID,
        );
        const turn = await createAgentTurnStore(o.db).getByCommand(cmdID);
        expect(turn?.authority.skillRevisionIds).toEqual([id]);
        if (turn?.authority.mode !== "build")
          expect(turn?.authority.requiredSkillRevisionIds).toEqual([id]);
        expect(turn?.state).toBe("completed");
        const observed = (await o.agent.get(o.pid, undefined, o.u))?.turn;
        expect(observed).toMatchObject({
          id: turn?.id,
          commandId: cmdID,
          engine: "mastra",
          mode: "plan",
          modelId: "controlled-skill-planning",
          state: "completed",
          skills: [{ id, revision: 1, name: requirementsInterviewSkill.name, loaded: true }],
        });
        expect(observed).not.toHaveProperty("authority");
        expect(observed).not.toHaveProperty("ownerToken");
        expect(JSON.stringify(observed)).not.toContain(requirementsInterviewSkill.instructions);
        expect(observed?.usage).toMatchObject({
          source: "mastra-provider",
          coverage: "complete",
          inputTokens: 1,
          outputTokens: 1,
          reasoningTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
        });
        expect(
          (await createProjectAgentController(o.db).get(o.pid, undefined, o.u))?.turn?.usage,
        ).toMatchObject({ source: "unavailable", inputTokens: null, outputTokens: null });
        expect(o.obs).toHaveLength(1);
        await expect(o.agent.get(o.pid, undefined, uid())).rejects.toMatchObject({
          code: "forbidden",
        });
        expect(o.obs).toMatchObject([{ instructions: true, reference: true, replacement: false }]);
        expect(o.obs[0]?.tools).toContain("skill");
        expect(o.obs[0]?.tools).toContain("skill_read");
        expect(await o.loaded(turn?.id ?? null)).toEqual([id]);
      }),
    30_000,
  );

  test(
    "admitted Plan loads its exact admitted revision even after a newer revision is saved",
    () =>
      withSkillFixture(async (o) => {
        const id = uid();
        await saveSys(o.skills, id, 0, requirementsInterviewSkill);
        await reqSkill(o.skills, id, "planning");
        const { conv, turns, turn } = await admitPlanTurn(
          o.db,
          o.pid,
          o.u,
          null,
          "Plan the next decision from this saved input.",
          {
            modelId: "controlled-skill-planning",
            resolveSkills: o.skills,
            recordUserMessage: true,
          },
        );
        const replID = uid();
        await saveSys(o.skills, replID, 1, {
          ...requirementsInterviewSkill,
          instructions: "Replacement content must not reach this admitted turn",
        });
        await o.agent.recover();
        await eventually(
          () => turns.get(turn.id),
          (r) => r?.state === "completed",
          "Admitted Plan did not load its exact admitted revision",
        );
        expect(o.obs).toMatchObject([
          { instructions: false, reference: false, replacement: false },
          { instructions: true, reference: false, replacement: false },
          { instructions: true, reference: true, replacement: false },
        ]);
        const retained = (await o.agent.get(o.pid, undefined, o.u))?.turn;
        expect(retained).toMatchObject({
          id: turn.id,
          skills: [{ id, revision: 1, loaded: true }],
        });
        expect(retained?.skills.some((s) => s.id === replID)).toBe(false);
        expect(
          skillRevisionInput.parse(await o.skills.library.inspect(id, admin)).content.instructions,
        ).toBe(requirementsInterviewSkill.instructions);
        await o.agent.message(
          o.pid,
          undefined,
          "Explicit fresh work uses latest revision",
          o.u,
          uid(),
        );
        expect(o.obs).toHaveLength(4);
        expect(o.obs[3]?.replacement).toBe(true);
        await o.db.client`DELETE FROM kabiro.ticket_conversation WHERE id=${conv.id}`;
        expect(
          await o.db.client`SELECT id FROM kabiro.agent_turn WHERE id=${turn.id}`,
        ).toHaveLength(0);
      }),
    30_000,
  );

  test(
    "canonical Skill commands enforce required baselines, per-library Reset, and membership",
    () =>
      withSkillFixture(async (o) => {
        const pub = {
          libraryId: uid(),
          revisionId: uid(),
          scope: "system",
          expectedRevision: 0,
          content: requirementsInterviewSkill,
        };
        const choice = {
          libraryId: pub.libraryId,
          role: "planning",
          scope: "system",
          state: "required",
        };
        const opt = {
          ...pub,
          libraryId: uid(),
          revisionId: uid(),
          content: { ...requirementsInterviewSkill, key: "owned-optional" },
        };
        const personal = { ...choice, scope: "personal", projectId: o.pid, state: "disable" };
        const own = { ...personal, libraryId: opt.libraryId, state: "enable" };

        for (const [name, args, actor, expected] of [
          ["saveSkill", [pub], "system", { ok: true }],
          ["saveSkillChoice", [choice], "system", { ok: true }],
          ["saveSkillChoice", [personal], "developer", { ok: false, status: 409 }],
          [
            "saveSkillChoice",
            [{ ...personal, state: "invalid" }],
            "developer",
            { ok: false, status: 400 },
          ],
          ["saveSkill", [opt], "system", { ok: true }],
          ["saveSkillChoice", [own], "developer", { ok: true }],
          ["saveSkillChoice", [{ ...own, state: "inherit" }], "developer", { ok: true }],
        ] as const)
          expect(await o.cmd(name, [...args], actor)).toMatchObject(expected);

        expect(
          await o.db.client.begin((sql) =>
            o.skills.resolve("planning", sql, { projectID: o.pid, userID: o.u }),
          ),
        ).toEqual([pub.revisionId]);
        const otherPid = uid();
        expect(await o.cmd("getSkillLibrary", [otherPid], "developer")).toMatchObject({
          ok: false,
          status: 404,
        });
        expect(
          await o.cmd("saveSkillChoice", [{ ...own, projectId: otherPid }], "developer"),
        ).toMatchObject({ ok: false, status: 404 });
        await o.db
          .client`DELETE FROM kabiro.project_membership WHERE project_id=${o.pid} AND user_id=${o.u}`;
        expect(await o.cmd("getSkillLibrary", [o.pid], "developer")).toMatchObject({
          ok: false,
          status: 404,
        });
        expect(await o.cmd("saveSkillChoice", [own], "developer")).toMatchObject({
          ok: false,
          status: 404,
        });
      }),
    30_000,
  );

  test(
    "Build installs exact native packages, records actual loading and keeps them across viewers",
    () =>
      withOwnedResource(kabiroProcess, async (proc) => {
        await proc.start();
        await withOwnedResource(
          () => buildFixture(undefined, undefined, proc.connect()),
          async (cur) => {
            const skills = createSkillController(cur.database);
            await cur.database.client.begin((sql) =>
              disableStarterSkillsIn(sql, cur.userID, cur.projectID, cur.database),
            );
            const revID = uid();
            const content = {
              ...requirementsInterviewSkill,
              key: "owned-build-discipline",
              roles: ["build" as const],
              instructions:
                "Stay within the approved Requirement and run its existing local checks. Owned exact Build instruction.",
              references: [
                {
                  path: "references/checks.md",
                  body: "Owned exact Build reference: report checks honestly and never replace human approval.",
                },
              ],
            };
            await saveSys(skills, revID, 0, content);
            await reqSkill(skills, revID, "build");
            const cmdID = uid();
            const ctrl = cur.controller();
            await ctrl.prompt(cur.changeID, "Implement within the exact scope", cur.userID, cmdID);
            await cur.requested;
            const turns = createAgentTurnStore(cur.database);
            const turn = await turns.getByCommand(cmdID);
            expect(turn?.authority.skillRevisionIds).toEqual([revID]);
            expect(turn?.authority.requiredSkillRevisionIds).toEqual([revID]);
            const payload = z
              .object({
                text: z.string(),
                skills: z.array(z.object({ id: z.string() })).optional(),
              })
              .parse(cur.payloads[0]);
            expect(payload.skills).toEqual([{ id: `kabiro-${revID}` }]);
            expect(payload.text).not.toContain(content.instructions);
            expect(payload.text).not.toContain(content.references[0]?.body ?? "missing reference");
            expect(payload.text).toContain(revID);
            const firstIntent = await createChangeAdmission(cur.database, buildModelID).intent(
              turn?.id ?? "missing",
            );
            const manifestBody = Buffer.from(
              firstIntent.skillManifest?.files[0]?.body ?? "",
              "base64",
            ).toString();
            expect(JSON.stringify(firstIntent.skillManifest)).not.toContain(content.instructions);
            expect(manifestBody).toContain(content.instructions);
            const native = createOpenCodeClient((req, path) =>
              cur.hub.request(cur.attemptID, "agent", req, path),
            );
            expect(
              await native.session.instructions.entry.list({ sessionID: cur.sessionID }),
            ).toEqual([{ key: `kabiro-skill-kabiro-${revID}`, value: manifestBody }]);

            await saveSys(skills, uid(), 1, {
              ...content,
              instructions: "Replacement must not reach shared work",
            });
            cur.finish();
            cur.release();
            await eventually(
              () => ctrl.get(cur.changeID),
              (v) => v.state === "committed" && v.turn?.state === "completed",
              "Owned Build did not commit with its admitted Skills",
            );
            const observed = (await ctrl.get(cur.changeID)).turn;
            expect(observed).toMatchObject({
              id: turn?.id,
              engine: "opencode",
              mode: "build",
              modelId: turn?.authority.modelId,
              skills: [{ id: revID, revision: 1, name: content.name, loaded: true }],
            });
            expect((await cur.controller().get(cur.changeID)).turn).toEqual(observed);
            expect((await ctrl.get(cur.changeID, uid())).turn).toBeUndefined();
            expect(
              (
                await cur.database.client<
                  Array<{ ids: string[] }>
                >`SELECT COALESCE(meta->'loadedSkillRevisionIds', '[]'::jsonb) AS ids FROM kabiro.agent_turn WHERE id=${turn?.id ?? null}`
              )[0]?.ids,
            ).toEqual([revID]);
            expect(cur.commitCalls).toEqual(["git-prepare-commit", "git-push"]);

            const adm = createChangeAdmission(cur.database, must(turn?.authority.modelId));
            const next = await adm.admit(cur.changeID, admin, {
              kind: "change-prompt",
              commandId: uid(),
              text: "Continue the shared Change",
            });
            expect(next.turn.authority.skillRevisionIds).toEqual([revID]);
            expect(next.turn.authority.requiredSkillRevisionIds).toEqual([revID]);
            const nextIntent = await adm.intent(next.turn.id);
            expect(nextIntent.skillManifest).toEqual(firstIntent.skillManifest);
            expect(nextIntent.skills).toEqual(firstIntent.skills);
            expect(nextIntent.text).not.toContain("Replacement must not reach shared work");
            const owner = await turns.claimPending(next.turn.id);
            if (!owner?.ownerToken) throw new Error("Owned next turn missing");
            await turns.failPending(owner.id, owner.ownerToken, "Owned frozen Skill assertion");
            await expect(
              cur.database.client.begin((sql) =>
                skills.resolve("build", sql, { projectID: cur.projectID, userID: cur.userID }),
              ),
            ).rejects.toMatchObject({ code: "unavailable" });
          },
        );
      }),
    30_000,
  );

  test.skipIf(process.env["KABIRO_LIVE_SKILL_PLAN"] !== "1")(
    "genuine configured Mastra model receives the approved planning Skill and records its actual loaded identity",
    () =>
      withSkillFixture(async (o) => {
        const revID = uid();
        await saveSys(o.skills, revID, 0, requirementsInterviewSkill);
        await reqSkill(o.skills, revID, "planning");
        const cmdID = uid();
        const res = await o.agent.message(
          o.pid,
          undefined,
          "We want an Inbox for Kabiro notifications. Explain which real human decisions remain before proposing requirements. Do not invent Project facts. Answer with a short assessment, not a Requirement yet.",
          o.u,
          cmdID,
        );
        expect(res?.entries.some((e) => e.actor === "project-agent")).toBe(true);
        expect(o.obs.length).toBeGreaterThan(0);
        expect(o.obs.every((x) => x.instructions && x.reference && !x.replacement)).toBe(true);
        const turn = await createAgentTurnStore(o.db).getByCommand(cmdID);
        expect(turn?.state).toBe("completed");
        expect(turn?.authority.skillRevisionIds).toEqual([revID]);
        expect(res?.turn?.usage.source).toBe("mastra-provider");
        expect(res?.turn?.usage.inputTokens).toBeGreaterThan(0);
        expect(res?.turn?.usage.outputTokens).toBeGreaterThan(0);
        expect(await o.loaded(turn?.id ?? null)).toEqual([revID]);
        console.log(
          `Genuine Plan loaded approved Skill ${revID} with ${turn?.authority.modelId}; isolated database cleanup follows.`,
        );
      }, true),
    120_000,
  );
});
