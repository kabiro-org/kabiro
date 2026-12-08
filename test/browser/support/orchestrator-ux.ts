import type { Page } from "@playwright/test";
import type { createDatabase } from "#db/client";
import { CommandError } from "../../../apps/kabiro/src/command-error";
import { mockKabiroFunctions } from "../../fixtures/server-functions";

type Database = ReturnType<typeof createDatabase>;

export async function mockUnavailableWorkspaceRuntime(page: Page, message: string) {
  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", message);
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", message);
      },
    },
  });
}

export async function seedOrchestratorUxProject(database: Database, userID: string) {
  const projectID = crypto.randomUUID();
  const slug = `ux-orch-${projectID.slice(0, 8)}`;
  const questionTicketID = crypto.randomUUID();
  const buildTicketID = crypto.randomUUID();
  const questionConvID = crypto.randomUUID();
  const buildConvID = crypto.randomUUID();
  const questionEntryID = crypto.randomUUID();
  const changeID = crypto.randomUUID();
  const revID = crypto.randomUUID();
  const approvalID = crypto.randomUUID();

  await database.client.begin(async (sql) => {
    await sql`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
      ) VALUES (
        ${projectID}, ${slug}, 'Orchestrator UX Proof',
        'https://example.invalid/ux.git', 'main', '.kabiro/actor-template.json', ${userID}, 'seaport-at-sunrise'
      )
    `;
    await sql`
      INSERT INTO kabiro.ticket(id, project_id, title, description, state, created_by)
      VALUES
        (${questionTicketID}, ${projectID}, 'Clarify billing flow', 'Need to decide invoice trigger.', 'ready', ${userID}),
        (${buildTicketID}, ${projectID}, 'Ship dark theme tokens', 'Apply warm dark surface tokens.', 'in-progress', ${userID})
    `;
    await sql`
      INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by)
      VALUES
        (${questionConvID}, ${projectID}, ${questionTicketID}, 'plan', ${userID}),
        (${buildConvID}, ${projectID}, ${buildTicketID}, 'build', ${userID})
    `;
    await sql`
      INSERT INTO kabiro.conversation_entry(id, conversation_id, ordinal, kind, actor, mode, body, payload)
      VALUES (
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
        })}::jsonb
      )
    `;
    const reqBody = JSON.stringify({
      summary: "Apply warm dark surface tokens.",
      acceptanceCriteria: ["Surface contrast >= 4.5"],
      nonGoals: [],
    });
    const digest = new Bun.CryptoHasher("sha256").update(reqBody).digest("hex");
    await sql`
      INSERT INTO kabiro.requirement_revision(id, ticket_id, ordinal, canonical_content, content_digest, created_by)
      VALUES (${revID}, ${buildTicketID}, 1, ${reqBody}, ${digest}, ${userID})
    `;
    await sql`
      UPDATE kabiro.ticket
      SET requirement_approval_id = ${approvalID},
          approved_requirement_revision_id = ${revID},
          requirement_approved_by = ${userID},
          requirement_approved_at = now()
      WHERE id = ${buildTicketID}
    `;
    await sql`
      INSERT INTO kabiro.change(
        id, project_id, ticket_id, requirement_approval_id, branch_name, base_sha, state, created_by
      ) VALUES (
        ${changeID}, ${projectID}, ${buildTicketID}, ${approvalID}, ${`kabiro/change-${changeID.replace(/-/g, "").slice(0, 12)}`}, ${"a".repeat(40)}, 'active', ${userID}
      )
    `;
    await sql`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, state, created_by, completed_at, payload
      ) VALUES (
        ${crypto.randomUUID()}, 'delivery.branch_create', 'change', ${changeID},
        ${`delivery.branch_create:${changeID}`}, 'succeeded', ${userID}, now(), '{}'::jsonb
      )
    `;
  });

  return { projectID, slug, questionTicketID };
}

export async function seedLinearCraftProject(database: Database, userID: string) {
  const projectID = crypto.randomUUID();
  const slug = `linear-craft-${projectID.slice(0, 8)}`;
  const ticketID = crypto.randomUUID();
  const wikiPageID = crypto.randomUUID();
  const commit = "b".repeat(40);

  await database.client.begin(async (sql) => {
    await sql`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
      ) VALUES (
        ${projectID}, ${slug}, 'Linear Craft Studio',
        'https://example.invalid/craft.git', 'main', '.kabiro/actor-template.json', ${userID}, 'seaport-at-sunrise'
      )
    `;
    await sql`
      INSERT INTO kabiro.ticket(id, project_id, title, description, state, created_by)
      VALUES (${ticketID}, ${projectID}, 'Instant optimistic ticket paint', 'Rendered straight from local Zero cache.', 'ready', ${userID})
    `;
    const wikiRevisionID = crypto.randomUUID();
    await sql`
      INSERT INTO kabiro.knowledge_page(id, project_id, slug, title, current_body, generated_body, source_commit_sha, created_by)
      VALUES (${wikiPageID}, ${projectID}, 'architecture-notes', 'Architecture Notes', 'Improve retry jitter for webhook delivery.', 'Improve retry jitter for webhook delivery.', ${commit}, ${userID})
    `;
    await sql`
      INSERT INTO kabiro.knowledge_revision(id, page_id, ordinal, kind, title, body, generated_body, source_commit_sha, created_by)
      VALUES (${wikiRevisionID}, ${wikiPageID}, 1, 'human', 'Architecture Notes', 'Improve retry jitter for webhook delivery.', 'Improve retry jitter for webhook delivery.', ${commit}, ${userID})
    `;
    await sql`
      UPDATE kabiro.knowledge_page SET current_revision_id = ${wikiRevisionID} WHERE id = ${wikiPageID}
    `;
  });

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
