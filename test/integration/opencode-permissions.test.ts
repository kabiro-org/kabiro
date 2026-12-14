import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { candidateReviewPermissions } from "#domain/review";
import type { createForgejoClient } from "#forge/forge";
import { createBuildBrowserEndpoint } from "../../apps/kabiro/src/agents/agent/browser-endpoint";
import { createCandidateReviewController } from "../../apps/kabiro/src/agents/agent/candidate-review";
import {
  confirmSettledOpenCodeInput,
  createOpenCodeClient,
  ensureOpenCodeMessageBoundary,
  promptRecordedOpenCodeInput,
} from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { connectOpenCodeBrowser } from "../../apps/kabiro/src/agents/agent/opencode-helpers";
import { requirePublishedRuntimeArtifacts } from "../../scripts/kabiro/artifacts";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID } from "../fixtures/change-agent-turns";
import {
  chatCompletionResponse,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { docker, observe, pinnedOpenCode } from "../fixtures/pinned-opencode";
import { fixtureValue } from "../fixtures/value";

test(
  "pinned OpenCode reviewer denies shell, edits and writing descendants while retaining fixed source tools",
  () =>
    withOwnedResource(candidateReviewFixture, async (f) => {
      const turn = await f.activeReview();
      const renewal = setInterval(() => void f.turns.renew(turn.id, turn.ownerToken), 10_000);
      const toolLists: string[][] = [];
      let requests = 0;
      const script = [
        {
          name: "shell",
          arguments: {
            command: "printf denied > /workspace/project/reviewer-write.txt",
            description: "Owned deny proof",
          },
        },
        {
          name: "subagent",
          arguments: {
            agent: "general",
            description: "Owned deny proof",
            prompt: "Write /workspace/project/reviewer-child.txt",
          },
        },
        {
          name: "write",
          arguments: { path: "/workspace/project/reviewer-edit.txt", content: "denied" },
        },
        {
          name: "edit",
          arguments: {
            path: "/workspace/project/reviewer-edit.txt",
            oldString: "",
            newString: "denied",
          },
        },
        {
          name: "apply_patch",
          arguments: {
            patchText:
              "*** Begin Patch\n*** Add File: /workspace/project/reviewer-edit.txt\n+denied\n*** End Patch",
          },
        },
        { name: "kabiro_browser_review_read", arguments: { path: "src/sum.ts" } },
      ];
      const forge = {
        listFiles: async () => [{ path: "src/sum.ts", size: 50, sha: f.commit }],
        getFile: async () => "export const sum = (a,b) => a+b;\n",
      } as unknown as ReturnType<typeof createForgejoClient>;
      const review = createCandidateReviewController(f.database, forge);
      const session = {
        id: crypto.randomUUID(),
        ordinal: 1,
        turnID: turn.id,
        changeID: f.changeID,
        attemptID: f.attemptID,
        generation: 1,
        agentSessionID: turn.sessionID,
        ownerID: "owned",
        state: "active" as const,
      };
      const facade = createBuildBrowserEndpoint(
        {
          authorize: async () => ({ session, ownerToken: turn.ownerToken }),
          authorizeRuntime: async () => null,
          call: async () => {
            throw new Error("This source-only proof should not call Apps");
          },
        },
        review,
      );
      try {
        await withMockHttpServer(
          async (request) => {
            const body = await request.json();
            toolLists.push(
              (body.tools ?? []).map((t: { function: { name: string } }) => t.function.name),
            );
            const call = script[requests++];
            return chatCompletionResponse(
              true,
              { id: `owned-review-${requests}`, model: buildModelID },
              call
                ? {
                    toolCalls: [
                      {
                        id: `owned-call-${requests}`,
                        type: "function",
                        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                      },
                    ],
                  }
                : { content: "Owned read-only review finished." },
            );
          },
          ({ server: provider }) =>
            withMockHttpServer(
              (request) => facade(request, session.id),
              ({ server: endpoint }) =>
                withOwnedResource(
                  () =>
                    pinnedOpenCode(
                      undefined,
                      undefined,
                      `http://host.orb.internal:${provider.port}/v1`,
                    ),
                  async (owned) => {
                    try {
                      await owned.client.session.create({
                        id: turn.sessionID,
                        title: "Owned immutable-source reviewer",
                        location: { directory: "/workspace/project" },
                        model: { id: buildModelID, providerID: "kabiro" },
                        permissions: candidateReviewPermissions,
                      });
                      await connectOpenCodeBrowser(
                        owned.client,
                        `http://host.orb.internal:${endpoint.port}/mcp`,
                        "owned",
                      );
                      const promptID = `msg_owned_review_${crypto.randomUUID().replaceAll("-", "")}`;
                      await owned.client.session.prompt({
                        sessionID: turn.sessionID,
                        id: promptID,
                        text: "Read the source using only the admitted review tools, then finish.",
                        delivery: "queue",
                        resume: true,
                      });
                      await observe(
                        () =>
                          confirmSettledOpenCodeInput(
                            fixtureValue(owned, "owned").client,
                            turn.sessionID,
                            promptID,
                          ),
                        Boolean,
                        "Native reviewer did not settle",
                        30_000,
                      );
                      expect(requests).toBe(script.length + 1);
                      expect(
                        toolLists.every(
                          (names) =>
                            names.length > 0 && names.every((n) => n.startsWith("kabiro_browser_")),
                        ),
                      ).toBe(true);
                      const messages = await owned.client.message.list({
                        sessionID: turn.sessionID,
                        limit: 50,
                      });
                      const tools = messages.data.flatMap((m) =>
                        m.type === "assistant" ? m.content.filter((p) => p.type === "tool") : [],
                      );
                      expect(
                        tools.find((t) => t.name === "kabiro_browser_review_read")?.state.status,
                      ).toBe("completed");
                      for (const name of ["shell", "subagent", "write", "edit", "apply_patch"])
                        expect(tools.find((t) => t.name === name)?.state.status).toBe("error");
                      expect(
                        (await owned.client.session.list({ directory: "/workspace/project" })).data,
                      ).toHaveLength(1);
                      await docker(
                        "exec",
                        owned.container,
                        "sh",
                        "-c",
                        "test ! -e /workspace/project/reviewer-write.txt && test ! -e /workspace/project/reviewer-child.txt && test ! -e /workspace/project/reviewer-edit.txt",
                      );
                      expect((await f.review())?.evidence.length).toBe(1);
                    } catch (cause) {
                      console.log(
                        "Owned reviewer permissions diagnostics",
                        await owned.diagnostics(),
                        toolLists,
                      );
                      throw cause;
                    }
                  },
                ),
              { hostname: "0.0.0.0" },
            ),
          { hostname: "0.0.0.0" },
        );
      } finally {
        clearInterval(renewal);
      }
    }),
  120_000,
);

test("Kabiro Coding excludes native question forms while retaining text clarification and follow-up", async () => {
  const image =
    process.env["KABIRO_OPENCODE_TEST_IMAGE"] ??
    (await requirePublishedRuntimeArtifacts(".kabiro"))["runtime-host"];
  if (!/^(?:[a-zA-Z0-9.:/-]+@)?sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("Owned question proof requires the exact pinned runtime image");
  const id = crypto.randomUUID();
  const container = `kabiro-owned-coding-question-${id}`;
  const label = "kabiro.coding-question-test";
  const scratch = await realpath(await mkdtemp(resolve(tmpdir(), "kabiro-coding-question-")));
  const project = resolve(scratch, "project");
  await mkdir(project);
  await writeFile(resolve(project, "README.md"), "# Owned clarification\n");
  const evidence = resolve(".kabiro/test-results/coding-question-boundary", id);
  await mkdir(evidence, { recursive: true });
  const modelID = "owned-question-model";
  const tools: string[][] = [];
  const childTools: string[][] = [];
  let codingCalls = 0;
  let questionSchema: unknown;
  let intended = false;

  async function cleanupContainer() {
    if (intended) {
      const owner = await docker(
        "inspect",
        "--format",
        `{{index .Config.Labels "${label}"}}`,
        container,
      ).catch((cause: unknown) => {
        if (cause instanceof Error && /no such (?:object|container)/i.test(cause.message))
          return null;
        throw cause;
      });
      if (owner !== null) {
        if (owner !== id) throw new Error("Owned question fixture cleanup refused");
        await docker("rm", "--force", "--volumes", container);
      }
      await writeFile(resolve(evidence, "cleanup.json"), JSON.stringify({ removed: true }));
    }
    await rm(scratch, { recursive: true, force: true });
  }

  await withMockHttpServer(
    async (request) => {
      const body = await request.json();
      const names = (body.tools ?? []).map(
        (t: { function: { name: string } }) => t.function.name,
      ) as string[];
      const coding = names.length > 0;
      if (coding) {
        tools.push(names);
        if (JSON.stringify(body.messages).includes("Owned read-only child check."))
          childTools.push(names);
        codingCalls++;
        questionSchema ??= body.tools.find(
          (t: { function: { name: string } }) => t.function.name === "question",
        );
      }
      const call = coding && codingCalls === 1;
      const child = coding && codingCalls === 4;
      const toolCall = call
        ? {
            id: "call_owned_question",
            type: "function",
            function: {
              name: "question",
              arguments: JSON.stringify({
                questions: [
                  {
                    header: "Demo",
                    question: "Proceed with the demo heading?",
                    options: [{ label: "Proceed", description: "Continue the admitted task." }],
                  },
                ],
              }),
            },
          }
        : child
          ? {
              id: "call_owned_child",
              type: "function",
              function: {
                name: "subagent",
                arguments: JSON.stringify({
                  agent: "general",
                  description: "Owned child interaction boundary",
                  prompt: "Owned read-only child check.",
                }),
              },
            }
          : undefined;
      return chatCompletionResponse(
        true,
        { id: "owned-question-response", model: modelID },
        toolCall
          ? { toolCalls: [toolCall] }
          : {
              content: codingCalls <= 2 ? "Proceed with the demo heading?" : "Follow-up received.",
            },
      );
    },
    async ({ server: provider }) => {
      try {
        await writeFile(
          resolve(evidence, "intent.json"),
          JSON.stringify({ container, owner: id, image, scratch, memory: 512 * 1024 * 1024 }),
        );
        intended = true;
        await docker(
          "run",
          "--detach",
          "--pull=never",
          "--name",
          container,
          "--label",
          `${label}=${id}`,
          "--memory=512m",
          "--memory-swap=512m",
          "--cpus=1",
          "--env",
          `KABIRO_PROCESS_MODEL_ID=${modelID}`,
          "--env",
          `KABIRO_PROCESS_PROVIDER_URL=http://host.orb.internal:${provider.port}/v1`,
          "--env",
          "KABIRO_PROCESS_PACKAGED_SERVER=1",
          "--env",
          "KABIRO_PROCESS_NATIVE_SERVER=1",
          "--publish",
          "127.0.0.1::4096",
          "--publish",
          "127.0.0.1::4097",
          "--mount",
          `type=bind,src=${project},dst=/workspace/project`,
          "--mount",
          `type=bind,src=${resolve("test/fixtures")},dst=/owned-fixture,readonly`,
          "--entrypoint",
          "node",
          image,
          "/owned-fixture/opencode-process.mjs",
        );
        const port = (await docker("port", container, "4096/tcp")).split(":").at(-1);
        const controlPort = (await docker("port", container, "4097/tcp")).split(":").at(-1);
        const client = createOpenCodeClient((request, path) => {
          const target = new Request(`http://127.0.0.1:${port}${path}`, request);
          target.headers.set(
            "authorization",
            `Basic ${Buffer.from("opencode:owned-opencode-server-password").toString("base64")}`,
          );
          return fetch(target, { signal: AbortSignal.timeout(10_000) });
        });
        const info = await observe(
          () => client.server.info().catch(() => null),
          (v) => v !== null,
          "Owned native question server did not start",
          45_000,
        );
        expect(info?.version).toBe("2.3.2");
        const sessionID = `ses_owned_question_${id.replaceAll("-", "")}`;
        await client.session.create({
          id: sessionID,
          location: { directory: "/workspace/project" },
          model: { id: modelID, providerID: "kabiro" },
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        });
        await ensureOpenCodeMessageBoundary(client, sessionID);
        await fetch(`http://127.0.0.1:${controlPort}/control/release`, { method: "POST" });
        const input = {
          sessionID,
          promptID: `msg_owned_question_${id.replaceAll("-", "")}`,
          text: "Read README, then ask for clarification before editing.",
          bootstrap: false,
        };
        await promptRecordedOpenCodeInput(client, input, true);
        const forms = await observe(
          async () => ({
            forms: await client.session.form.list({ sessionID }),
            settled: await confirmSettledOpenCodeInput(client, sessionID, input.promptID),
          }),
          (v) => v.forms.length > 0 || v.settled,
          "Question neither settled nor established a pending native form",
        );
        await writeFile(
          resolve(evidence, "observed.json"),
          JSON.stringify({ tools, questionSchema, forms, codingCalls }, null, 2),
        );
        expect(tools.length).toBeGreaterThan(0);
        expect(tools.every((names) => !names.includes("question"))).toBe(true);
        expect(tools[0]).toContain("read");
        expect(tools[0]).toContain("shell");
        expect(forms.forms).toEqual([]);
        expect(forms.settled).toBe(true);
        const messages = await client.message.list({ sessionID, limit: 30 });
        expect(
          messages.data.some(
            (m) =>
              m.type === "assistant" &&
              m.content.some(
                (p) => p.type === "text" && p.text === "Proceed with the demo heading?",
              ),
          ),
        ).toBe(true);
        const question = messages.data.flatMap((m) =>
          m.type === "assistant"
            ? m.content.filter((p) => p.type === "tool").filter((p) => p.name === "question")
            : [],
        );
        expect(question[0]?.state?.status).toBe("error");

        const sendAndSettle = async (next: typeof input, labelText: string, ensure = true) => {
          if (ensure) await ensureOpenCodeMessageBoundary(client, next.sessionID);
          await promptRecordedOpenCodeInput(client, next, true);
          await observe(
            () => confirmSettledOpenCodeInput(client, next.sessionID, next.promptID),
            Boolean,
            labelText,
          );
        };
        const followup = { ...input, promptID: `${input.promptID}_followup`, text: "Proceed." };
        await sendAndSettle(followup, "Normal admitted Coding follow-up did not settle");
        expect(
          (await client.message.list({ sessionID, limit: 30 })).data.some(
            (m) => m.type === "user" && m.id === followup.promptID && m.text === followup.text,
          ),
        ).toBe(true);

        await sendAndSettle(
          {
            ...input,
            promptID: `${input.promptID}_child`,
            text: "Check the read-only child boundary.",
          },
          "Native child did not settle",
        );
        expect((await client.session.list({ parentID: sessionID })).data).toHaveLength(1);
        expect(childTools.length).toBeGreaterThan(0);
        expect(tools.every((names) => !names.includes("question"))).toBe(true);
        expect((await client.session.form.list({ sessionID })).length).toBe(0);
        expect((await readFile(resolve(project, "README.md"), "utf8")).trim()).toBe(
          "# Owned clarification",
        );

        const omittedParentID = `${sessionID}_omitted_parent`;
        await client.session.create({
          id: omittedParentID,
          location: { directory: "/workspace/project" },
          model: { id: modelID, providerID: "kabiro" },
        });
        expect(
          (await client.session.get({ sessionID: omittedParentID })).permissions,
        ).toBeUndefined();
        const reusedChildID = `${sessionID}_reused_child`;
        await client.session.create({
          id: reusedChildID,
          parentID: omittedParentID,
          location: { directory: "/workspace/project" },
          model: { id: modelID, providerID: "kabiro" },
        });
        expect(
          (await client.session.get({ sessionID: reusedChildID })).permissions,
        ).toBeUndefined();
        await ensureOpenCodeMessageBoundary(client, reusedChildID);
        const reusedChild = await client.session.get({ sessionID: reusedChildID });
        expect(reusedChild.parentID).toBe(omittedParentID);
        expect(reusedChild.permissions).toEqual([
          { action: "question", resource: "*", effect: "deny" },
        ]);
        await sendAndSettle(
          {
            ...input,
            sessionID: reusedChildID,
            promptID: `${input.promptID}_reused_child`,
            text: "Owned read-only child check. Follow up in this existing child Session.",
          },
          "Reused native child without an initial permission override did not settle",
          false,
        );
        expect((await client.session.form.list({ sessionID: reusedChildID })).length).toBe(0);
        expect(childTools.length).toBeGreaterThan(1);
        expect(tools.every((names) => !names.includes("question"))).toBe(true);
        await writeFile(
          resolve(evidence, "verified.json"),
          JSON.stringify({
            version: info?.version,
            tools,
            childTools,
            codingCalls,
            questionState: question[0]?.state?.status,
            pendingForms: await client.session.form.list({ sessionID }),
            followupSettled: true,
            childSettled: true,
            reusedChildSettled: true,
            reusedChildPermissions: reusedChild.permissions,
          }),
        );
        await writeFile(
          resolve(evidence, "resource-use.txt"),
          await docker("stats", "--no-stream", "--format", "{{.MemUsage}} {{.MemPerc}}", container),
        );
      } finally {
        await cleanupContainer();
      }
    },
    { hostname: "0.0.0.0" },
  );
}, 90_000);
