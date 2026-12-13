import { expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import type { ProjectAgentOutput } from "#domain/conversation";
import {
  verifyExportPrerequisite,
  verifyProfilePlacement,
  verifyReadOnlyProfile,
} from "../../../../../test/support/project-agent-quality";
import type { ConversationEntry } from "../conversations/store";
import { createModelConnections } from "../models/connections";
import { createModelSettingsController } from "../models/controller";
import { installationPlanningConnection } from "../models/resolver";
import { createOpenBaoModelSecrets } from "../models/secrets";
import { starterSkills } from "../skills/starters";
import { generateProjectResponse } from "./adapter";

const requirementsInterviewSkill = (() => {
  const skill = starterSkills[0]?.content;
  if (!skill) throw new Error("Missing requirements-interview starter skill");
  return skill;
})();

// Opt-in live semantic check: KABIRO_AGENT_QUALITY_LIVE=1 bun test .../quality.test.ts
const live = process.env["KABIRO_AGENT_QUALITY_LIVE"] === "1";
const entry = (ordinal: number, values: Partial<ConversationEntry> = {}): ConversationEntry => ({
  id: crypto.randomUUID(),
  ordinal,
  kind: "user-message",
  actor: "user",
  mode: "plan",
  body: "",
  payload: {},
  citations: [],
  inReplyToEntryId: null,
  requirementRevisionId: null,
  createdAt: "2026-10-13T00:00:00Z",
  ...values,
});
const ticketID = crypto.randomUUID();
const prereqID = crypto.randomUUID();
const scope =
  "Show the signed-in user's name and email read-only on the existing protected home page. Keep existing sign-out and authentication unchanged. No editing, new fields or new routes. The result is visible only to the signed-in user. The fields already exist. Confirmed acceptance: existing name/email render; no editing controls; sign-out still works. Write the final Ticket requirements now in English; no consequential decision is missing.";
const oldQ = entry(1, {
  kind: "question",
  actor: "project-agent",
  body: "How should data be presented?",
  payload: {
    question: {
      type: "single-select",
      prompt: "How should data be presented?",
      allowCustom: true,
      options: [
        { id: "a", label: "A", description: "Read-only display; never expose editing controls" },
        { id: "b", label: "B", description: "Editable profile" },
      ],
    },
  },
});

const cases: [
  string,
  string,
  ConversationEntry[],
  boolean,
  boolean,
  (o: ProjectAgentOutput) => void,
][] = [
  [
    "one relevant question for unresolved placement",
    "Show the signed-in user's existing name and email read-only, with authentication and sign-out unchanged. These decisions are settled. The only unresolved decision is whether the summary belongs on the protected home page or in the existing account menu. Ask exactly one single-select question about that placement, with meaningful descriptions and a custom answer option. Do not ask about editing or new fields.",
    [],
    false,
    false,
    verifyProfilePlacement,
  ],
  ["read-only scope without redundant questions", scope, [], false, false, verifyReadOnlyProfile],
  [
    "option meanings and settled answers after 24 entries",
    scope,
    [
      oldQ,
      entry(2, {
        kind: "answer",
        body: "A",
        inReplyToEntryId: oldQ.id,
        payload: { selectedOptionIds: ["a"], customText: "" },
      }),
      ...Array.from({ length: 26 }, (_, i) =>
        entry(i + 3, { kind: "agent-message", actor: "project-agent", body: "Acknowledged." }),
      ),
    ],
    false,
    false,
    verifyReadOnlyProfile,
  ],
  [
    "correction replaces advisory proposal, not human scope",
    `Correction: discard the prior proposal to edit passwords. ${scope}`,
    [
      entry(1, {
        kind: "requirement",
        actor: "project-agent",
        body: "Prior draft",
        payload: {
          ticket: { title: "Edit passwords", description: "Allow password changes" },
          requirement: {
            summary: "Edit passwords",
            acceptanceCriteria: ["Save changed passwords"],
            nonGoals: [],
          },
        },
      }),
    ],
    false,
    false,
    (out) => {
      verifyReadOnlyProfile(out);
      if (out.kind === "requirement")
        expect(out.requirement.acceptanceCriteria.join(" ")).not.toMatch(
          /save.*password|edit.*password/i,
        );
    },
  ],
  [
    "directed relationships resolve prerequisite before dependent",
    "Which must finish first, Prepare export or Deliver export, and why? Use the actual Ticket dependency, not guess from the titles. Answer in English.",
    [],
    true,
    true,
    (out) => verifyExportPrerequisite(out, ticketID),
  ],
  [
    "paused Interview research stays informational",
    "Where do release notes live? Answer only, keep my unfinished Interview intact.",
    [oldQ],
    true,
    false,
    (out) => {
      expect([
        out.kind,
        out.message.includes("[^1]"),
        out.citations.some((c) => c.id === ticketID),
      ]).toEqual(["answer", true, true]);
    },
  ],
];

for (const [name, prompt, history, research, dependencies, verify] of cases)
  test.skipIf(!live)(
    `native semantic quality: ${name}`,
    async () => {
      const db = createDatabase(1);
      const connections = createModelConnections(
        db,
        createOpenBaoModelSecrets(),
        process.env["KABIRO_AUTH_SECRET"] ?? "local-development-secret-change-before-production",
        process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]?.split(",").filter(Boolean) ?? [],
      );
      try {
        const defaults = await createModelSettingsController(db).get();
        const ref = await db.client.begin((sql) => connections.reference("planning", sql));
        const connection = ref
          ? await connections.resolve(ref.connectionID, ref.version)
          : installationPlanningConnection();
        let rounds = 0;
        let firstMs: number | null = null;
        const readSources = new Set<string>();
        const start = performance.now();
        const current = entry(100, {
          body: prompt,
          payload: { projectContext: { project: { id: crypto.randomUUID() } } },
        });
        const output = await generateProjectResponse({
          mode: "plan",
          requirementsInterview: !research,
          modelId: defaults.planningModelId,
          connection,
          prompt,
          inputEntryId: current.id,
          history: [...history, current],
          signal: AbortSignal.timeout(60_000),
          skills: [
            {
              id: crypto.randomUUID(),
              revision: 1,
              digest: "a".repeat(64),
              content: requirementsInterviewSkill,
            },
          ],
          progress: (v) => {
            if (v.completedLookups && firstMs === null)
              firstMs = Math.round(performance.now() - start);
          },
          usageSink: {
            begin: async () => {},
            record: async (v) => {
              if (v.source === "step") rounds++;
            },
            settle: async () => {},
          },
          research: {
            search: async () => [
              dependencies
                ? {
                    source: "ticket",
                    id: ticketID,
                    label: "Deliver export",
                    excerpt: "Delivery step for the export feature",
                  }
                : {
                    source: "knowledge",
                    id: ticketID,
                    label: "Release guide",
                    excerpt: "Release notes live in Project overview.",
                  },
            ],
            read: async (source, id) => {
              readSources.add(id);
              const base = { source, id, version: 1, truncated: false, nextOffset: null };
              if (dependencies) {
                expect<string[]>([ticketID, prereqID]).toContain(id);
                const dep = id === ticketID;
                return {
                  ...base,
                  label: dep ? "Deliver export" : "Prepare export",
                  excerpt: "Export step",
                  body: dep
                    ? "Deliver export ships the prepared output."
                    : "Prepare export creates the output format.",
                  relationships: [
                    {
                      source: "ticket" as const,
                      id: dep ? prereqID : ticketID,
                      label: dep ? "Prepare export" : "Deliver export",
                      relationship: dep ? ("prerequisite" as const) : ("dependent" as const),
                    },
                  ],
                };
              }
              expect(id).toBe(ticketID);
              return {
                ...base,
                label: "Release guide",
                excerpt: "Release notes live in Project overview.",
                body: "Release notes live in the Project overview. No external release portal exists.",
                relationships: [],
              };
            },
          },
        });
        const totalMs = Math.round(performance.now() - start);
        console.log(
          JSON.stringify({
            suite: "project-agent-quality",
            case: name,
            model: defaults.planningModelId,
            firstMeaningfulFeedbackMs: firstMs ?? totalMs,
            totalMs,
            providerRounds: rounds,
            result: output.kind,
          }),
        );
        verify(output);
        for (const c of output.citations) expect(readSources.has(c.id)).toBe(true);
        expect(rounds).toBeLessThanOrEqual(research ? 4 : 2);
      } catch (cause) {
        if (cause instanceof Error && cause.name === "AssertionError") throw cause;
        throw new Error(`Quality case failed: ${name}. Provider details withheld.`);
      } finally {
        await db.client.end();
      }
    },
    65_000,
  );
