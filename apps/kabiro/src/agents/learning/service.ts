import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { ticketConversation } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { canonicalRequirementContent } from "#domain/requirement";
import { projectAccessIn } from "../../platform/access/authority";
import { requireSetupReady } from "../../platform/setup/execution-gate";
import { CommandError } from "../../shared/command-error";

type LearningDatabase = ReturnType<typeof createDatabase>;

const AUDIT_TITLE = "Repository audit & guardrail review";
const AUDIT_DESCRIPTION = [
  "Perform an on-demand clean-context audit of the repository default branch.",
  "",
  "### Scope",
  "- Inspect repository architecture, `.kabiro/` runtime configuration, CI checks, and linter/typecheck setup.",
  "- Identify recurring defect patterns, dead abstractions, trust-boundary smells, or missing idiomatic guardrails.",
  "- Propose concrete, minimal improvements backed by file paths and verification commands.",
].join("\n");

const AUDIT_ACCEPTANCE_CRITERIA = [
  "Audit the repository's current default branch and document concrete findings with exact file paths.",
  "Implement any approved guardrails using the repository's existing linter, analyzer, or check toolchain.",
  "Verify every change against the repository's standard check command.",
];

const AUDIT_NON_GOALS = [
  "Do not weaken security, confirmed requirements, independent review, or protected Verification gates.",
  "Do not introduce a competing lint framework when an established check toolchain already exists.",
];

export function createLearningService(database: LearningDatabase) {
  return {
    async auditRepository(userId: string, projectId: string): Promise<{ ticketId: string }> {
      const pid = z.uuid().parse(projectId);
      return database.client.begin(async (sql) => {
        const authority = await projectAccessIn(sql, userId, pid);
        if (!authority.develop && !authority.manage)
          throw new CommandError(
            "forbidden",
            "Project Developer or Manager access is required to start a repository audit.",
          );
        await requireSetupReady(sql, pid);
        const db = drizzleTransaction(sql);
        const ticketId = crypto.randomUUID();
        await insertInitialTicketIn(db, {
          id: ticketId,
          projectId: pid,
          title: AUDIT_TITLE,
          description: AUDIT_DESCRIPTION,
          state: "ready",
          createdBy: userId,
          authoring: {
            requirement: {
              id: crypto.randomUUID(),
              canonicalContent: canonicalRequirementContent({
                summary:
                  "Run a clean-context repository audit and implement approved idiomatic guardrails.",
                acceptanceCriteria: AUDIT_ACCEPTANCE_CRITERIA,
                nonGoals: AUDIT_NON_GOALS,
              }),
            },
            document: { id: crypto.randomUUID(), authorKind: "ai" },
          },
        });
        await db.insert(ticketConversation).values({
          id: crypto.randomUUID(),
          projectId: pid,
          ticketId,
          mode: "plan",
          createdBy: userId,
        });
        await notifyInvalidation(
          db,
          conversationInvalidationEvents({ projectId: pid, ticketId, audience: "shared" }),
        );
        return { ticketId };
      });
    },
  };
}
