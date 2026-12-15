import { expect, test } from "bun:test";
import type { createForgejoClient } from "#forge/forge";
import { createProjectAgentsController } from "../../apps/kabiro/src/agents/studio/controller";
import {
  seedMember,
  seedProjectGraph,
  seedUser,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";

function createMemoryForge(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const branches = new Map<string, string>([["main", "a".repeat(40)]]);
  const prs: Array<{ branch: string; title: string; url: string }> = [];
  let rev = 1;

  const forge = {
    getDefaultBranch: async () => ({
      name: "main",
      headSha: branches.get("main") ?? "a".repeat(40),
    }),
    getDefaultBranchCached: async () => ({
      name: "main",
      headSha: branches.get("main") ?? "a".repeat(40),
    }),
    listFiles: async () =>
      [...files.entries()].map(([path, content]) => ({
        path,
        sha: "b".repeat(40),
        size: Buffer.byteLength(content),
      })),
    getOptionalFile: async (_repo: unknown, path: string) => files.get(path) ?? null,
    getBranch: async (_repo: unknown, branch: string) => {
      const sha = branches.get(branch);
      return sha ? { name: branch, headSha: sha } : null;
    },
    ensureBranch: async (_repo: unknown, branch: string, sha: string) => {
      branches.set(branch, sha);
    },
    upsertFiles: async (input: {
      branch: string;
      files: readonly ({ path: string; content: string } | { path: string; delete: true })[];
    }) => {
      for (const f of input.files) {
        if ("delete" in f) files.delete(f.path);
        else files.set(f.path, f.content);
      }
      const nextSha = String(rev++).padStart(40, "c");
      branches.set(input.branch, nextSha);
      branches.set("main", nextSha);
      return { commitSha: nextSha };
    },
    getPullRequest: async (_repo: unknown, base: string, head: string) => {
      const found = prs.find((p) => p.branch === head);
      if (!found) return null;
      return {
        number: 1,
        url: found.url,
        state: "open",
        merged: false,
        baseBranch: base,
        baseSha: branches.get(base) ?? "a".repeat(40),
        headBranch: head,
        headSha: branches.get(head) ?? "a".repeat(40),
      };
    },
    ensurePullRequest: async (input: { headBranch: string; title: string }) => {
      const url = `https://forge.example/org/repo/pulls/${prs.length + 1}`;
      prs.push({ branch: input.headBranch, title: input.title, url });
      return { url, number: prs.length };
    },
  } as unknown as ReturnType<typeof createForgejoClient>;

  return { forge, files, prs };
}

test("repo-first Agents Studio discovers manifest agents, enforces roles, and patches content non-destructively", async () => {
  await withTestDb(async (database) => {
    const projectId = uid();
    const { userId: devId } = await seedProjectGraph(database.client, {
      projectId,
      projectSlug: "repo-agents-studio",
      projectName: "Repo Agents Studio",
      repositoryUrl: "https://forge.example/kabiro/repo-agents.git",
    });
    const contributorId = await seedUser(database.client, {
      email: "contributor@studio.test",
      name: "Contributor",
    });
    await seedMember(database.client, projectId, contributorId, {
      role: "product-contributor",
      manageProject: false,
    });
    const outsiderId = await seedUser(database.client, {
      email: "outsider@studio.test",
      name: "Outsider",
    });

    const mem = createMemoryForge({
      ".kabiro/agents.json": JSON.stringify({
        version: 1,
        agents: [
          {
            id: "support",
            name: "Support Assistant",
            description: "Helps users",
            model: "google/gemini-3.5-flash-lite",
            reasoningEffort: "minimal",
            instructionsPath: "apps/api/agents/support/instructions.md",
            knowledgeDir: "apps/api/agents/support/knowledge",
            evalsPath: "apps/api/agents/support/evals.json",
            capabilities: { tools: ["search"], memory: true },
            runtime: { kind: "http", app: "api", chatPath: "/chat", voiceWsPath: "/voice" },
          },
        ],
      }),
      "apps/api/agents/support/instructions.md": "You are Support.",
      "apps/api/agents/support/evals.json": JSON.stringify([
        {
          id: "refund-1",
          category: "Billing",
          name: "Refund policy",
          prompt: "Refund?",
          expected: "30 days",
          initialChecks: { expectedTools: ["search"] },
        },
      ]),
    });

    const controller = createProjectAgentsController({
      database,
      forge: mem.forge,
      forgeOwner: "kabiro",
    });

    await expect(controller.snapshot(outsiderId, projectId)).rejects.toThrow();

    const devSnap = await controller.snapshot(devId, projectId);
    expect(devSnap.hasAgentsManifest).toBe(true);
    expect(devSnap.canDevelop).toBe(true);
    expect(devSnap.agents).toHaveLength(1);
    expect(devSnap.agents[0]?.model).toBe("google/gemini-3.5-flash-lite");
    expect(devSnap.evals).toHaveLength(1);

    const contribSnap = await controller.snapshot(contributorId, projectId);
    expect(contribSnap.canDevelop).toBe(false);
    expect(contribSnap.canContribute).toBe(true);

    await expect(
      controller.scaffoldAgent(contributorId, projectId, { name: "Blocked Agent" }),
    ).rejects.toThrow();

    const instrOutcome = await controller.saveInstructions(
      contributorId,
      projectId,
      "support",
      "Updated support rules.",
    );
    expect(instrOutcome.mode).toBe("pull-request");
    expect(mem.files.get("apps/api/agents/support/instructions.md")).toBe(
      "Updated support rules.\n",
    );

    const docOutcome = await controller.uploadKnowledge(contributorId, projectId, "support", {
      fileName: "faq.md",
      mediaType: "text/markdown",
      base64: Buffer.from("Refunds take 30 days.").toString("base64"),
    });
    expect(docOutcome.filesWritten).toEqual(["apps/api/agents/support/knowledge/faq.md"]);

    const evalOutcome = await controller.upsertEval(contributorId, projectId, "support", {
      category: "Policy",
      name: "Escalation",
      prompt: "Delete my account",
      expected: "Hands off to human team",
    });
    expect(evalOutcome.evalKey).toBe("escalation");
    const evalsJson = JSON.parse(
      mem.files.get("apps/api/agents/support/evals.json") ?? "[]",
    ) as Array<Record<string, unknown>>;
    expect(evalsJson).toHaveLength(2);
    expect(evalsJson[0]?.["initialChecks"]).toEqual({ expectedTools: ["search"] });

    await controller.deleteKnowledge(
      contributorId,
      projectId,
      "support",
      "apps/api/agents/support/knowledge/faq.md",
    );
    expect(mem.files.has("apps/api/agents/support/knowledge/faq.md")).toBe(false);

    await controller.deleteEval(contributorId, projectId, "support", "escalation");
    const afterDelete = JSON.parse(
      mem.files.get("apps/api/agents/support/evals.json") ?? "[]",
    ) as Array<Record<string, unknown>>;
    expect(afterDelete).toHaveLength(1);

    const scaffolded = await controller.scaffoldAgent(devId, projectId, {
      name: "Billing Bot",
      description: "Handles invoices",
      instructions: "Be concise.",
    });
    expect(scaffolded.slug).toBe("billing-bot");
    expect(mem.files.has("src/mastra/agents/billing-bot/instructions.md")).toBe(true);
    expect(mem.files.get(".kabiro/agents.json")).toContain('"billing-bot"');

    const batchOutcome = await controller.upsertEvalBatch(contributorId, projectId, "support", [
      { name: "Batch One", prompt: "Q1", expected: "A1" },
      { name: "Batch Two", prompt: "Q2", expected: "A2" },
    ]);
    expect(batchOutcome.count).toBe(2);
    expect(JSON.parse(mem.files.get("apps/api/agents/support/evals.json") ?? "[]")).toHaveLength(3);

    const contribVoice = await controller.resolveVoiceTarget(contributorId, projectId, "support");
    expect(contribVoice).toMatchObject({ ok: false, status: 403 });

    const voiceTarget = await controller.resolveVoiceTarget(devId, projectId, "support");
    expect(voiceTarget).toMatchObject({ ok: false, status: 409 });
  });
});
