import type { Page } from "@playwright/test";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  approveTicketRequirement,
  seedKnowledgePage,
  sha,
  uid,
} from "../../fixtures/integration-helpers";
import { seedBrowserProject } from "./browser-seed";

type Database = ReturnType<typeof createDatabase>;

export async function seedOrchestratorUxProject(database: Database, userID: string) {
  const [
    projectID,
    questionTicketID,
    buildTicketID,
    projectConvID,
    questionConvID,
    buildConvID,
    questionEntryID,
    broadcastEntryID,
  ] = [uid(), uid(), uid(), uid(), uid(), uid(), uid(), uid()];
  const slug = `ux-orch-${projectID.slice(0, 8)}`;

  await seedBrowserProject(database, userID, {
    id: projectID,
    slug,
    name: "Orchestrator UX Proof",
    repositoryUrl: "https://example.invalid/ux.git",
    tickets: [
      {
        id: questionTicketID,
        title: "Clarify billing flow",
        description: "Need to decide invoice trigger.",
        state: "ready",
      },
      {
        id: buildTicketID,
        title: "Ship dark theme tokens",
        description: "Apply warm dark surface tokens.",
        state: "in-progress",
      },
    ],
  });
  await database.client.begin(async (sql) => {
    await sql`
      INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, space, mode, created_by)
      VALUES
        (${projectConvID}, ${projectID}, NULL, 'project', 'plan', ${userID}),
        (${questionConvID}, ${projectID}, ${questionTicketID}, 'ticket', 'plan', ${userID}),
        (${buildConvID}, ${projectID}, ${buildTicketID}, 'ticket', 'build', ${userID})
    `;
    await sql`
      INSERT INTO kabiro.conversation_entry(id, conversation_id, ordinal, kind, actor, mode, body, payload)
      VALUES
        (
          ${broadcastEntryID}, ${projectConvID}, 1, 'agent-message', 'project-agent', 'plan',
          'Ship dark theme tokens: Checks passed — ready for review',
          ${JSON.stringify({
            workerBroadcast: {
              ticketId: buildTicketID,
              gate: "ready-for-review",
              gateKey: `ready-for-review:${buildTicketID}:seed`,
              summary: "Checks passed — ready for review",
            },
          })}::text::jsonb
        ),
        (
          ${questionEntryID}, ${questionConvID}, 1, 'question', 'project-agent', 'plan',
          'When should invoices generate?',
          ${JSON.stringify({
            question: {
              type: "single-select",
              prompt: "When should invoices generate?",
              options: [
                { id: "opt-monthly", label: "Monthly on the 1st" },
                { id: "opt-checkout", label: "Immediately at checkout" },
              ],
              allowCustom: true,
            },
          })}::text::jsonb
        )
    `;
    await sql`
      INSERT INTO kabiro.inbox_item(id, user_id, item_key, kind, event_id, project_id, ticket_id, title, preview, target, target_id, needs_action, unread)
      VALUES (
        ${uid()}, ${userID}, ${`question:${questionEntryID}`}, 'question', ${questionEntryID},
        ${projectID}, ${questionTicketID}, 'Clarify billing flow', 'When should invoices generate?',
        'conversation', ${questionEntryID}, true, true
      )
    `;
    await approveTicketRequirement(
      sql,
      buildTicketID,
      userID,
      JSON.stringify({
        summary: "Apply warm dark surface tokens.",
        acceptanceCriteria: ["Surface contrast >= 4.5"],
        nonGoals: [],
      }),
    );
    await sql`
      UPDATE kabiro.ticket SET
        branch_name = ${`kabiro/change-${buildTicketID.replace(/-/g, "").slice(0, 12)}`},
        base_sha = ${sha("a")},
        delivery_state = 'building'
      WHERE id = ${buildTicketID}
    `;
  });
  await notifyInvalidation(database.db, [
    { projectId: projectID, scope: "inbox" },
    { projectId: projectID, scope: "conversation" },
  ]);

  return { projectID, slug, questionTicketID };
}

export async function seedLinearCraftProject(database: Database, userID: string) {
  const [projectID, ticketID] = [uid(), uid()];
  const slug = `linear-craft-${projectID.slice(0, 8)}`;

  await seedBrowserProject(database, userID, {
    id: projectID,
    slug,
    name: "Linear Craft Studio",
    repositoryUrl: "https://example.invalid/craft.git",
    ticket: {
      id: ticketID,
      title: "Instant optimistic ticket paint",
      description: "Rendered straight from local planning cache.",
      state: "ready",
    },
  });
  await seedKnowledgePage(
    database.client,
    projectID,
    userID,
    "architecture-notes",
    "Architecture Notes",
    "Improve retry jitter for webhook delivery.",
    { commitSha: sha("b"), revisionId: uid() },
  );

  return { projectID, slug, ticketID };
}

export async function selectDraftEditorRange(page: Page, start: number, end: number) {
  await page.evaluate(
    ({ from, to }) => {
      const editable = document.querySelector('.ticket-draft-workspace [contenteditable="true"]');
      if (!editable) return;
      const walker = document.createTreeWalker(editable, NodeFilter.SHOW_TEXT);
      const node = walker.nextNode();
      if (!node?.textContent) return;
      const range = document.createRange();
      range.setStart(node, from);
      range.setEnd(node, to);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      editable.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    },
    { from: start, to: end },
  );
}

export async function dispatchStageDockDrag(
  page: Page,
  kind: string,
  xRatio: number,
  events: ReadonlyArray<"dragenter" | "dragover" | "drop">,
) {
  await page.evaluate(
    ({ itemKind, ratio, eventTypes }) => {
      const stage = document.querySelector<HTMLElement>(".desktop-stage");
      if (!stage) throw new Error("desktop-stage missing");
      const rect = stage.getBoundingClientRect();
      const dt = new DataTransfer();
      dt.setData("application/x-kabiro-dock-item", JSON.stringify({ kind: itemKind }));
      dt.setData("text/plain", itemKind);
      for (const type of eventTypes) {
        stage.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: rect.left + rect.width * ratio,
            clientY: rect.top + rect.height * 0.5,
          }),
        );
      }
    },
    { itemKind: kind, ratio: xRatio, eventTypes: events },
  );
}
