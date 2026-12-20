import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { type SkillContent, skillRevisionInput } from "#domain/skills-and-mcp";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { starterSkills } from "../../apps/kabiro/src/agents/skills/starters";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import {
  fixture as buildFixture,
  buildModelID,
  disableStarterSkillsIn,
} from "../fixtures/change-agent-turns";
import {
  admitTestTurn,
  applyEnv,
  chatCompletionResponse,
  createMockOpenAIServer,
  seedMember,
  seedProjectGraph,
  seedUser,
  signInWithAdminPassword,
  uid,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import {
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const reqSkillContent = fixtureValue(
  starterSkills.find((s) => s.content.key === "requirements-interview"),
  "requirements-interview starter skill",
).content;
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const admin = "01994a7d-0000-7000-8000-000000000001";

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
) {
  let m = libs.get(skills);
  if (!m) {
    m = new Map();
    libs.set(skills, m);
  }
  const libraryId = m.get(content.key) ?? uid();
  m.set(content.key, libraryId);
  await skills.library.save(
    { libraryId, revisionId, expectedRevision, content, scope: "system" },
    admin,
  );
  return skills.library.inspect(revisionId, admin);
}

const sysPub = (content: SkillContent = reqSkillContent) => ({
  libraryId: uid(),
  revisionId: uid(),
  scope: "system",
  expectedRevision: 0,
  content,
});

async function createSkillFixture() {
  const modelID = "controlled-skill-planning";
  const obs: Array<{
    model: string;
    instructions: boolean;
    reference: boolean;
    replacement: boolean;
    tools: string[];
  }> = [];
  const provider = createMockOpenAIServer((raw) => {
    const body = providerRequest.parse(raw);
    const msgs = JSON.stringify(body.messages);
    const o = {
      model: body.model,
      instructions: msgs.includes(reqSkillContent.instructions.replaceAll("\n", "\\n")),
      reference: msgs.includes(
        reqSkillContent.references
          .map((r) => r.body)
          .join("\n")
          .replaceAll("\n", "\\n"),
      ),
      replacement: msgs.includes("Replacement content must not reach this admitted turn"),
      tools: (body.tools ?? []).map((t) => t.function.name),
    };
    obs.push(o);
    const skillName = `${msgs}${JSON.stringify(body.tools ?? [])}`.match(
      /kabiro-[a-f0-9-]{36}/,
    )?.[0];
    const toolCall =
      skillName && (!o.instructions || !o.reference)
        ? {
            id: `call_${o.instructions ? "read" : "load"}`,
            type: "function",
            function: {
              name: "skill_read",
              arguments: JSON.stringify(
                o.instructions
                  ? { name: skillName, path: "references/decision-checklist.md" }
                  : { name: skillName },
              ),
            },
          }
        : undefined;
    return chatCompletionResponse(
      body.stream,
      { id: "chatcmpl-approved-skill", created: 1, model: body.model },
      toolCall
        ? { toolCalls: [toolCall] }
        : {
            content: JSON.stringify({
              output: { kind: "answer", message: "Checklist loaded.", citations: [] },
            }),
          },
    );
  });
  const proc = await kabiroProcess({ KABIRO_PROJECT_AGENT_MODEL: modelID });
  const db = proc.connect();
  let restoreEnv: (() => void) | undefined;
  const dispose = async () => {
    restoreEnv?.();
    await provider.dispose();
    await db.client.end();
    await proc.dispose();
  };
  try {
    await proc.start();
    restoreEnv = applyEnv({
      KABIRO_PLANNING_MODEL_BASE_URL: "",
      KABIRO_PLANNING_MODEL_API_KEY: "",
      KABIRO_MODEL_BASE_URL: provider.baseURL,
      KABIRO_MODEL_API_KEY: "owned-skill-provider-capability",
      KABIRO_PROJECT_AGENT_MODEL: modelID,
    });
    const u = uid();
    const devEmail = `skills-${u}@kabiro.local`;
    await seedUser(db.client, { id: u, name: "Skill Developer", email: devEmail });
    const { projectId: pid } = await seedProjectGraph(db.client, {
      existingUserId: admin,
      projectName: "Skill Project",
      repositoryUrl: "https://example.invalid/skill.git",
      membership: false,
    });
    await seedMember(db.client, pid, u, { role: "developer", updatedBy: admin });
    await db.db.transaction((tx) => disableStarterSkillsIn(tx, u, pid, db));
    const sysCookie = await proc.signIn();
    const devCookie = await signInWithAdminPassword(db.client, proc.base, u, devEmail, admin);
    const cmd = async (name: string, data?: unknown, actor: "system" | "developer" = "system") =>
      must(
        await decodeResponse<unknown>(
          await fetch(
            await kabiroFunctionRequest(proc.base, name, data, {
              cookie: actor === "system" ? sysCookie : devCookie,
            }),
          ),
        ),
        "Skill result",
      );
    return {
      db,
      u,
      pid,
      obs,
      cmd,
      skills: createSkillController(db),
      agent: createProjectAgentController(db),
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

describe("skill library & planning", () => {
  test(
    "private cross-Project library, exact manager copies, choice inheritance, and Build installation",
    () =>
      withTestDb(async (database, proc) => {
        await proc.start();
        const [author, collaborator] = [
          await seedUser(database.client, { name: "Author" }),
          await seedUser(database.client, { name: "Collaborator" }),
        ];
        const [{ projectId: project }, { projectId: secondProject }] = [
          await seedProjectGraph(database.client, {
            existingUserId: admin,
            projectName: "Skill proof",
            membership: false,
          }),
          await seedProjectGraph(database.client, {
            existingUserId: admin,
            projectName: "Skill proof",
            membership: false,
          }),
        ];
        for (const id of [project, secondProject])
          for (const user of [author, collaborator])
            await seedMember(database.client, id, user, {
              role: "product-contributor",
              manageProject: user === collaborator,
              updatedBy: admin,
            });

        const skills = createSkillController(database);
        const resolvePlan = (projectID: string) =>
          database.db.transaction((tx) =>
            skills.resolve("planning", tx, { projectID, userID: author }),
          );
        const hasEntry = async (actor: string, id: string, proj = project, byRev = false) =>
          (await skills.getLibrary(actor, proj)).entries.some((e) =>
            byRev ? e.current.id === id : e.id === id,
          );
        const choosePlan = (
          actor: string,
          libraryId: string,
          scope: "personal" | "project",
          state: "enable" | "disable" | "inherit" | "required",
        ) =>
          skills.chooseLibrary(
            { libraryId, scope, state, projectId: project, role: "planning" },
            actor,
            project,
          );

        expect([
          (await skills.getLibrary(author, project)).entries.length,
          (await resolvePlan(project)).length,
        ]).toEqual([7, 2]);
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
        expect([
          await hasEntry(author, libraryId, secondProject),
          await hasEntry(collaborator, libraryId),
        ]).toEqual([true, false]);
        await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
          "not found",
        );
        await expect(
          skills.library.save({ ...save, revisionId: uid() }, collaborator),
        ).rejects.toThrow("not found");
        await expect(
          skills.library.save(
            { ...save, libraryId: uid(), revisionId: uid(), scope: "project", projectId: project },
            author,
          ),
        ).rejects.toThrow("manager");

        await choosePlan(author, libraryId, "personal", "enable");
        expect(await resolvePlan(project)).toContain(revisionId);
        expect(await resolvePlan(secondProject)).not.toContain(revisionId);

        await admitTestTurn(database, {
          projectId: project,
          userId: author,
          text: "Use corporate guidance.",
          modelId: "controlled",
          skillRevisionIds: [revisionId],
          recordUserMessage: false,
        });
        await expect(skills.library.inspect(revisionId, collaborator, project)).rejects.toThrow(
          "not found",
        );

        const ticketId = uid();
        await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by) VALUES (${ticketId},${project},'Shared Skill','Inspect.',${author})`;
        await admitTestTurn(database, {
          projectId: project,
          userId: author,
          ticketId,
          text: "Use on Ticket.",
          modelId: "controlled",
          skillRevisionIds: [revisionId],
          recordUserMessage: false,
        });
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
          "shared",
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
        expect(await hasEntry(collaborator, libraryId)).toBe(false);
        await expect(skills.library.inspect(nextRevision, collaborator, project)).rejects.toThrow(
          "not found",
        );
        expect(await resolvePlan(project)).toContain(nextRevision);

        await choosePlan(collaborator, sharedLibraryId, "project", "required");
        await expect(choosePlan(author, sharedLibraryId, "personal", "disable")).rejects.toThrow(
          "required",
        );
        await choosePlan(author, libraryId, "personal", "inherit");
        const effective = await resolvePlan(project);
        expect([
          effective.includes(sharedRevision.id),
          effective.includes(revisionId),
          effective.includes(nextRevision),
          await hasEntry(collaborator, nextRevision, project, true),
        ]).toEqual([true, false, false, false]);

        // Build installs exact native packages and keeps them frozen across viewers and follow-up prompts.
        await withOwnedResource(
          () => buildFixture(undefined, undefined, database),
          async (cur) => {
            await cur.database.db.transaction((tx) =>
              disableStarterSkillsIn(tx, cur.userID, cur.projectID, cur.database),
            );
            const revID = uid();
            const buildContent = {
              ...reqSkillContent,
              key: "owned-build-discipline",
              roles: ["build" as const],
              instructions: "Stay within the approved Requirement. Owned exact Build instruction.",
              references: [{ path: "references/checks.md", body: "Report checks honestly." }],
            };
            await saveSys(skills, revID, 0, buildContent);
            const entry = must(
              (await skills.getLibrary(admin)).entries.find((e) => e.current.id === revID),
              "Skill",
            );
            await skills.chooseLibrary(
              { libraryId: entry.id, scope: "system", role: "build", state: "required" },
              admin,
            );
            const cmdID = uid();
            const ctrl = cur.controller();
            await ctrl.prompt(cur.changeID, "Implement within scope", cur.userID, cmdID);
            await cur.requested;
            const turns = createAgentTurnStore(cur.database);
            const turn = await turns.getByCommand(cmdID);
            expect([
              turn?.authority.skillRevisionIds,
              turn?.authority.requiredSkillRevisionIds,
            ]).toEqual([[revID], [revID]]);
            const payload = z
              .object({
                text: z.string(),
                skills: z.array(z.object({ id: z.string() })).optional(),
              })
              .parse(cur.payloads[0]);
            expect([
              payload.skills,
              payload.text.includes(buildContent.instructions),
              payload.text.includes(buildContent.references[0]?.body ?? "missing"),
              payload.text.includes(revID),
            ]).toEqual([[{ id: `kabiro-${revID}` }], false, false, true]);
            const firstIntent = await createChangeAdmission(cur.database, buildModelID).intent(
              turn?.id ?? "missing",
            );
            const manifestBody = Buffer.from(
              firstIntent.skillManifest?.files[0]?.body ?? "",
              "base64",
            ).toString();
            expect([
              JSON.stringify(firstIntent.skillManifest).includes(buildContent.instructions),
              manifestBody.includes(buildContent.instructions),
            ]).toEqual([false, true]);
            const native = createOpenCodeClient((req, path) =>
              cur.hub.request(cur.attemptID, "agent", req, path),
            );
            expect(
              await native.session.instructions.entry.list({ sessionID: cur.sessionID }),
            ).toEqual([{ key: `kabiro-skill-kabiro-${revID}`, value: manifestBody }]);

            cur.finish();
            cur.release();
            await eventually(
              () => ctrl.get(cur.changeID),
              (v) => v.state === "committed" && v.turn?.state === "completed",
              "Build did not commit",
            );
            const observed = (await ctrl.get(cur.changeID)).turn;
            expect(observed).toMatchObject({
              id: turn?.id,
              engine: "opencode",
              mode: "build",
              modelId: turn?.authority.modelId,
              skills: [{ id: revID, revision: 1, name: buildContent.name }],
            });
            expect([
              (await cur.controller().get(cur.changeID)).turn,
              (await ctrl.get(cur.changeID, uid())).turn,
              cur.commitCalls,
            ]).toEqual([observed, undefined, ["git-prepare-commit", "git-push"]]);

            const adm = createChangeAdmission(cur.database, must(turn?.authority.modelId));
            const next = await adm.admit(cur.changeID, admin, {
              kind: "change-prompt",
              commandId: uid(),
              text: "Continue",
            });
            expect([
              next.turn.authority.skillRevisionIds,
              next.turn.authority.requiredSkillRevisionIds,
            ]).toEqual([[revID], [revID]]);
            expect(await adm.intent(next.turn.id)).toMatchObject({
              skillManifest: firstIntent.skillManifest,
              skills: firstIntent.skills,
            });
            await turns.failPending(
              must(await turns.getPending(next.turn.id), "next turn").id,
              "Frozen assertion",
            );
            const replID = uid();
            await saveSys(skills, replID, 1, {
              ...buildContent,
              instructions: "Updated build guidance",
            });
            expect([
              (await skills.library.inspect(replID, admin)).content.instructions,
              await cur.database.db.transaction((tx) =>
                skills.resolve("build", tx, { projectID: cur.projectID, userID: cur.userID }),
              ),
            ]).toEqual(["Updated build guidance", [replID]]);
          },
        );
      }),
    120_000,
  );

  test(
    "System publication, Plan turn loading, revision advancement, and canonical command enforcement",
    () =>
      withOwnedResource(createSkillFixture, async (o) => {
        const pub = sysPub();
        const choice = {
          libraryId: pub.libraryId,
          scope: "system",
          role: "planning",
          state: "required",
        };
        const opt = sysPub({ ...reqSkillContent, key: "owned-optional" });
        const personal = { ...choice, scope: "personal", projectId: o.pid, state: "disable" };
        const own = { ...personal, libraryId: opt.libraryId, state: "enable" };

        for (const [name, arg, actor, expected] of [
          [
            "saveSkill",
            { ...pub, content: { ...reqSkillContent, scripts: ["run.sh"] } },
            "system",
            { ok: false, status: 400 },
          ],
          ["saveSkill", pub, "system", { ok: true }],
          ["saveSkill", pub, "system", { ok: true }],
          ["saveSkillChoice", choice, "system", { ok: true }],
          ["saveSkillChoice", personal, "developer", { ok: false, status: 409 }],
          [
            "saveSkillChoice",
            { ...personal, state: "invalid" },
            "developer",
            { ok: false, status: 400 },
          ],
          ["saveSkill", opt, "system", { ok: true }],
          ["saveSkillChoice", own, "developer", { ok: true }],
          ["saveSkillChoice", { ...own, state: "inherit" }, "developer", { ok: true }],
        ] as const)
          expect(await o.cmd(name, arg, actor)).toMatchObject(expected);

        await expect(
          o.skills.library.save({ ...pub, libraryId: uid(), revisionId: uid() }, o.u),
        ).rejects.toMatchObject({ code: "forbidden" });
        await expect(
          o.skills.chooseLibrary({ ...choice, role: "build" }, admin),
        ).rejects.toMatchObject({ code: "conflict" });
        await expect(o.skills.chooseLibrary(choice, o.u)).rejects.toMatchObject({
          code: "forbidden",
        });
        expect(
          await o.db.db.transaction((tx) =>
            o.skills.resolve("planning", tx, { projectID: o.pid, userID: o.u }),
          ),
        ).toEqual([pub.revisionId]);

        const cmdID = uid();
        await o.agent.message({
          projectId: o.pid,
          text: "Investigate remaining decisions.",
          userId: o.u,
          commandId: cmdID,
        });
        const turn = await createAgentTurnStore(o.db).getByCommand(cmdID);
        expect([turn?.authority.skillRevisionIds, turn?.state]).toEqual([
          [pub.revisionId],
          "completed",
        ]);
        if (turn?.authority.mode !== "build")
          expect(turn?.authority.requiredSkillRevisionIds).toEqual([pub.revisionId]);
        const observed = (await o.agent.get(o.pid, undefined, o.u))?.turn;
        expect(observed).toMatchObject({
          id: turn?.id,
          commandId: cmdID,
          engine: "native",
          mode: "plan",
          modelId: "controlled-skill-planning",
          state: "completed",
          skills: [{ id: pub.revisionId, revision: 1, name: reqSkillContent.name }],
        });
        expect(observed).not.toHaveProperty("authority");
        expect(JSON.stringify(observed)).not.toContain(reqSkillContent.instructions);
        await expect(o.agent.get(o.pid, undefined, uid())).rejects.toMatchObject({
          code: "forbidden",
        });
        expect(o.obs).toMatchObject([{ instructions: true, reference: true, replacement: false }]);
        expect(o.obs[0]?.tools).toContain("skill_read");

        o.obs.length = 0;
        const {
          conversation: conv,
          turns,
          turn: recoveredTurn,
        } = await admitTestTurn(o.db, {
          projectId: o.pid,
          userId: o.u,
          text: "Plan next decision.",
          modelId: "controlled-skill-planning",
          resolveSkills: (tx) =>
            o.skills.resolve("planning", tx, { projectID: o.pid, userID: o.u }),
        });
        await o.agent.recover();
        await eventually(
          () => turns.get(recoveredTurn.id),
          (r) => r?.state === "completed",
          "Recovered Plan did not complete",
        );
        expect(o.obs).toMatchObject([
          { instructions: false, reference: false, replacement: false },
          { instructions: true, reference: false, replacement: false },
          { instructions: true, reference: true, replacement: false },
        ]);
        expect(
          skillRevisionInput.parse(await o.skills.library.inspect(pub.revisionId, admin)).content
            .instructions,
        ).toBe(reqSkillContent.instructions);
        const replID = uid();
        await o.skills.library.save(
          {
            libraryId: pub.libraryId,
            revisionId: replID,
            expectedRevision: 1,
            scope: "system",
            content: {
              ...reqSkillContent,
              instructions: `${reqSkillContent.instructions}\nReplacement content must not reach this admitted turn`,
            },
          },
          admin,
        );
        await expect(o.skills.library.inspect(pub.revisionId, admin)).rejects.toThrow("not found");
        expect(
          skillRevisionInput.parse(await o.skills.library.inspect(replID, admin)).content
            .instructions,
        ).toContain("Replacement content must not reach this admitted turn");
        await o.agent.message({
          projectId: o.pid,
          text: "Fresh work uses latest revision",
          userId: o.u,
          commandId: uid(),
        });
        expect(o.obs.at(-1)?.replacement).toBe(true);
        await o.db.client`DELETE FROM kabiro.ticket_conversation WHERE id=${conv.id}`;
        expect(
          await o.db.client`SELECT id FROM kabiro.agent_turn WHERE id=${recoveredTurn.id}`,
        ).toHaveLength(0);

        const expectNotFound = async (projectId: string, choiceArg: object) => {
          for (const [name, args] of [
            ["getSkillLibrary", { projectId }],
            ["saveSkillChoice", choiceArg],
          ] as const)
            expect(await o.cmd(name, args, "developer")).toMatchObject({ ok: false, status: 404 });
        };
        const otherPid = uid();
        await expectNotFound(otherPid, { ...own, projectId: otherPid });
        await o.db
          .client`DELETE FROM kabiro.project_membership WHERE project_id=${o.pid} AND user_id=${o.u}`;
        await expectNotFound(o.pid, own);
      }),
    60_000,
  );
});
