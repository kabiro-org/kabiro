import { expect, test } from "bun:test";
import { z } from "zod";
import { type SkillContent, skillRevisionInput } from "#domain/skills-and-mcp";
import { activeRuns } from "../../apps/kabiro/src/agents/active-runs";
import { prepareBuildRun } from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { starterSkills } from "../../apps/kabiro/src/agents/skills/starters";
import { fixture as buildFixture, disableStarterSkillsIn } from "../fixtures/change-agent-turns";
import {
  applyEnv,
  chatCompletionResponse,
  createMockOpenAIServer,
  seedMember,
  seedProjectGraph,
  seedUser,
  uid,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { fixtureValue } from "../fixtures/value";

const reqSkillContent = fixtureValue(
  starterSkills.find((s) => s.content.key === "requirements-interview"),
  "requirements-interview starter skill",
).content;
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

test(
  "skill library enforces scopes, inheritance, Build manifest installation/freezing, and Plan skill_read loading",
  () =>
    withTestDb(async (db) => {
      await seedUser(db.client, { id: admin, name: "Admin", admin: true });
      const [author, collaborator] = [
        await seedUser(db.client, { name: "Author" }),
        await seedUser(db.client, { name: "Collaborator" }),
      ];
      const [{ projectId: project }, { projectId: secondProject }] = [
        await seedProjectGraph(db.client, {
          existingUserId: admin,
          projectName: "Skill proof",
          membership: false,
        }),
        await seedProjectGraph(db.client, {
          existingUserId: admin,
          projectName: "Skill proof 2",
          membership: false,
        }),
      ];
      for (const id of [project, secondProject])
        for (const user of [author, collaborator])
          await seedMember(db.client, id, user, {
            role: "product-contributor",
            manageProject: user === collaborator,
            updatedBy: admin,
          });

      const skills = createSkillController(db);
      const resolvePlan = (projectID: string) =>
        db.db.transaction((tx) => skills.resolve("planning", tx, { projectID, userID: author }));
      const choosePlan = (
        actor: string,
        libraryId: string,
        scope: "personal" | "project",
        state: "enable" | "disable" | "inherit",
      ) =>
        skills.choose(
          { libraryId, scope, state, projectId: project, role: "planning" },
          actor,
          project,
        );

      // 1. Personal/project/system scoping & override inheritance.
      const libraryId = uid();
      const content: SkillContent = {
        key: "corporate-design",
        name: "Corporate design",
        description: "Use for interfaces",
        instructions: "Use our blue.",
        roles: ["planning", "build"],
        references: [],
      };
      const save = {
        libraryId,
        scope: "personal" as const,
        content,
      };
      await skills.save(save, author);
      expect(
        (await skills.view(collaborator, project)).entries.some((e) => e.id === libraryId),
      ).toBe(false);
      await expect(
        skills.save({ ...save, libraryId: uid(), scope: "project", projectId: project }, author),
      ).rejects.toThrow("manager");
      await choosePlan(author, libraryId, "personal", "enable");
      expect(await resolvePlan(project)).toContain(libraryId);
      expect(await resolvePlan(secondProject)).not.toContain(libraryId);

      const sharedLibraryId = uid();
      await skills.save(
        {
          libraryId: sharedLibraryId,
          scope: "project",
          projectId: project,
          content,
        },
        collaborator,
      );
      await choosePlan(collaborator, sharedLibraryId, "project", "enable");
      expect(await resolvePlan(project)).toContain(sharedLibraryId);
      await choosePlan(author, sharedLibraryId, "personal", "disable");
      expect(await resolvePlan(project)).not.toContain(sharedLibraryId);

      // 2. Build installs native skill manifest and freezes selection across follow-up prompts.
      await withOwnedResource(
        () => buildFixture(undefined, undefined, db),
        async (cur) => {
          await cur.database.db.transaction((tx) =>
            disableStarterSkillsIn(tx, cur.userID, cur.projectID, cur.database),
          );
          const sysLibId = uid();
          const buildContent = {
            ...reqSkillContent,
            key: "owned-build-discipline",
            roles: ["build" as const],
            instructions: "Owned exact Build instruction.",
            references: [{ path: "references/checks.md", body: "Report checks honestly." }],
          };
          await skills.save(
            {
              libraryId: sysLibId,
              scope: "system",
              content: buildContent,
            },
            admin,
          );
          await skills.choose(
            { libraryId: sysLibId, scope: "system", role: "build", state: "enable" },
            admin,
          );
          const cmdID = uid();
          const ctrl = cur.controller();
          await ctrl.prompt(cur.changeID, "Implement within scope", cur.userID, cmdID);
          await cur.requested;
          const run = activeRuns.byCommand(cmdID);
          expect(run?.skillRevisionIds).toEqual([sysLibId]);
          cur.finish();
          cur.release();
          await eventually(
            () => ctrl.get(cur.changeID),
            (v) => v.state === "committed" && v.turn?.state === "completed",
          );
          const next = await prepareBuildRun(
            cur.database,
            cur.changeID,
            admin,
            { kind: "change-prompt", commandId: uid(), text: "Continue" },
            {
              model: (tx, ctx) =>
                createModelsController(cur.database).resolveRole("build", tx, ctx),
            },
          );
          expect(next.run.skillRevisionIds).toEqual([sysLibId]);
          const manifestBody = Buffer.from(
            next.intent.skillManifest?.files[0]?.body ?? "",
            "base64",
          ).toString();
          expect(manifestBody).toContain(buildContent.instructions);
        },
      );

      // 3. System publication & Plan turn loads skill via skill_read, then advances on newer revision.
      const modelID = "controlled-skill-planning";
      const obs: Array<{ instructions: boolean; replacement: boolean; tools: string[] }> = [];
      const provider = createMockOpenAIServer((raw) => {
        const body = providerRequest.parse(raw);
        const msgs = JSON.stringify(body.messages);
        const o = {
          instructions: msgs.includes(reqSkillContent.instructions.replaceAll("\n", "\\n")),
          replacement: msgs.includes("Replacement content must not reach"),
          tools: (body.tools ?? []).map((t) => t.function.name),
        };
        obs.push(o);
        const skillName = `${msgs}${JSON.stringify(body.tools ?? [])}`.match(
          /kabiro-[a-f0-9-]{36}/,
        )?.[0];
        return chatCompletionResponse(
          body.stream,
          { id: "chatcmpl-skill", created: 1, model: body.model },
          skillName && !o.instructions
            ? {
                toolCalls: [
                  {
                    id: "call_load",
                    type: "function",
                    function: {
                      name: "skill_read",
                      arguments: JSON.stringify({ name: skillName }),
                    },
                  },
                ],
              }
            : {
                toolCalls: [
                  {
                    id: "obj",
                    type: "function",
                    function: {
                      name: "generate_object",
                      arguments: JSON.stringify({
                        output: { kind: "answer", message: "Checklist loaded.", citations: [] },
                      }),
                    },
                  },
                ],
              },
        );
      });
      const restoreEnv = applyEnv({
        KABIRO_PLANNING_MODEL_BASE_URL: "",
        KABIRO_PLANNING_MODEL_API_KEY: "",
        KABIRO_MODEL_BASE_URL: provider.baseURL,
        KABIRO_MODEL_API_KEY: "owned-skill-key",
        KABIRO_PROJECT_AGENT_MODEL: modelID,
      });
      const agent = createProjectAgentController(db);
      try {
        await db.db.transaction((tx) => disableStarterSkillsIn(tx, author, secondProject, db));
        const sysPlanLib = uid();
        await skills.save(
          {
            libraryId: sysPlanLib,
            scope: "system",
            content: reqSkillContent,
          },
          admin,
        );
        await skills.choose(
          { libraryId: sysPlanLib, scope: "system", role: "planning", state: "enable" },
          admin,
        );
        await agent.message({
          projectId: secondProject,
          text: "Investigate.",
          userId: author,
          commandId: uid(),
        });
        expect(obs[0]?.tools).toContain("skill_read");
        expect(obs.at(-1)?.instructions).toBe(true);
        await skills.save(
          {
            libraryId: sysPlanLib,
            scope: "system",
            content: {
              ...reqSkillContent,
              instructions: `${reqSkillContent.instructions}\nReplacement content must not reach`,
            },
          },
          admin,
        );
        expect(
          skillRevisionInput.parse(
            (await skills.view(admin)).entries.find((e) => e.id === sysPlanLib)?.current,
          ).content.instructions,
        ).toContain("Replacement content");
        await agent.message({
          projectId: secondProject,
          text: "Fresh work",
          userId: author,
          commandId: uid(),
        });
        expect(obs.at(-1)?.replacement).toBe(true);
      } finally {
        await agent.shutdown();
        restoreEnv();
        await provider.dispose();
      }
    }),
  90_000,
);
