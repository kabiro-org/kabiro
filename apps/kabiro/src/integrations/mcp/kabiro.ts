import { and, eq, sql as expression, isNull } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { epic, ticket } from "#db/schema";
import { createPlanningTicketIn } from "#db/ticket-authoring";
import { deterministicUuid } from "#domain/digests";
import { versionSuggestions } from "#domain/project";
import type { JsonValue } from "#domain/schema-primitives";
import { type ActiveRun, activeRuns } from "../../agents/active-runs";
import { appendConversationEntry, ensureConversationIn } from "../../agents/conversations/api";
import type { ModelToolDef } from "../../agents/models/execution-policy";
import { createPlanningService } from "../../planning/board/service";
import { CommandError } from "../../shared/command-error";
import { readLatestChangeChecks, readProjectReleasesSummary } from "./sources";

const actionKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const titleSchema = z.string().trim().min(1).max(200);
const descSchema = z.string().max(10_000);
const stageSchema = z.enum(["ideas", "requirements"]);
const createTicketSchema = z.strictObject({
  key: actionKey,
  title: titleSchema,
  description: descSchema.default(""),
  stage: stageSchema.default("requirements"),
});

type ActionCitation = { source: "ticket" | "epic"; id: string; label: string; reference: number };
type TurnActionResult<O> = { outcome: O; kind: string; body: string; citations: ActionCitation[] };
type KabiroTurn = Pick<
  ActiveRun,
  "id" | "kind" | "projectId" | "ticketId" | "conversationId" | "userId"
> & { personalChat?: boolean | undefined };

export type KabiroMCPInput = {
  database: ReturnType<typeof createDatabase>;
  turn: KabiroTurn;
  signal: AbortSignal;
  authorize(): Promise<void>;
  canDevelop?: () => Promise<boolean>;
  requireDevelopment?: () => Promise<void>;
  coordinator?: {
    promptWorker(
      changeID: string,
      text: string,
      userID: string,
      commandID: string,
    ): Promise<unknown>;
    stopWorker(changeID: string): Promise<unknown>;
  };
  created?(id: string): void;
  observedTicket?(id: string): void;
};

const escMd = (s: string) => s.replace(/[\\`*_{}[\]<>]/g, "\\$&");
const isPersonalPlanChat = (t: KabiroTurn) =>
  t.kind === "plan" && t.ticketId === null && t.conversationId !== null && t.personalChat !== false;
const cite = (source: "ticket" | "epic", id: string, label: string): ActionCitation[] => [
  { source, id, label, reference: 1 },
];
const hasStartedWorker = (r: { branchName: string | null; deliveryState: string | null }) =>
  r.branchName !== null || r.deliveryState !== null;
const hasActiveWorker = (r: { branchName: string | null; deliveryState: string | null }) =>
  hasStartedWorker(r) && r.deliveryState !== "delivered" && r.deliveryState !== "failed";

async function loadTicket(
  db: DbExecutor,
  projectId: string,
  ticketId: string,
  notFound = "Ticket not found in this Project.",
) {
  const [row] = await db
    .select({
      id: ticket.id,
      title: ticket.title,
      description: ticket.description,
      state: ticket.state,
      version: ticket.version,
      branchName: ticket.branchName,
      baseSha: ticket.baseSha,
      deliveryState: ticket.deliveryState,
      deliveryError: ticket.deliveryError,
      createdAt: expression<string>`${ticket.createdAt}::text`,
      updatedAt: expression<string>`${ticket.updatedAt}::text`,
    })
    .from(ticket)
    .where(and(eq(ticket.id, ticketId), eq(ticket.projectId, projectId), isNull(ticket.trashedAt)))
    .limit(1);
  if (!row) throw new CommandError("not-found", notFound);
  return row;
}

async function loadEpic(db: DbExecutor, projectId: string, epicId: string) {
  const [row] = await db
    .select({ id: epic.id, title: epic.title })
    .from(epic)
    .where(and(eq(epic.id, epicId), eq(epic.projectId, projectId)))
    .limit(1);
  if (!row) throw new CommandError("not-found", "Epic not found in this Project.");
  return row;
}

async function commitTurnNotice<O>(
  database: ReturnType<typeof createDatabase>,
  turn: KabiroTurn,
  key: string,
  signal: AbortSignal,
  execute: (db: DbExecutor) => Promise<TurnActionResult<O>>,
  forbidden = "Action requires an active personal Project chat.",
): Promise<O> {
  if (!isPersonalPlanChat(turn) || !turn.conversationId)
    throw new CommandError("forbidden", forbidden);
  const convId = turn.conversationId;
  const lostMsg = "Kabiro action no longer owns this conversation.";
  if (!activeRuns.get(turn.id)) throw new CommandError("forbidden", lostMsg);
  signal.throwIfAborted();
  return database.db.transaction(async (tx) => {
    if (!activeRuns.get(turn.id)) throw new CommandError("forbidden", lostMsg);
    const entry = await execute(tx);
    await appendConversationEntry(tx, convId, {
      kind: "agent-message",
      actor: "system",
      mode: "plan",
      body: entry.body,
      payload: {
        kabiroAction: {
          kind: entry.kind,
          turnId: turn.id,
          key,
          result: entry.outcome as JsonValue,
        },
      },
      citations: entry.citations,
      inReplyToEntryId: null,
      requirementRevisionId: null,
    });
    return entry.outcome;
  });
}

export function createKabiroTicketCommand(database: ReturnType<typeof createDatabase>) {
  return async (turnID: string, value: unknown, signal: AbortSignal) => {
    const input = createTicketSchema.parse(value);
    signal.throwIfAborted();
    const run = activeRuns.get(turnID);
    const msg = "Ticket creation requires an active personal Project chat.";
    if (!run) throw new CommandError("forbidden", msg);
    return commitTurnNotice(
      database,
      run,
      input.key,
      signal,
      async (db) => {
        const outcome = await createPlanningTicketIn(db, run.userId, {
          id: deterministicUuid(`kabiro-ticket:${run.id}:${input.key}`),
          projectId: run.projectId,
          title: input.title,
          description: input.description,
          state: input.stage === "ideas" ? "inbox" : "ready",
        });
        return {
          kind: "create-ticket",
          outcome,
          body: `Created **${escMd(input.title)}** in ${input.stage === "ideas" ? "Ideas" : "Requirements"}.[^1]`,
          citations: cite("ticket", outcome.id, outcome.title),
        };
      },
      msg,
    );
  };
}

export function createKabiroTools(input: KabiroMCPInput): Record<string, ModelToolDef> {
  const { database, turn, signal, coordinator } = input;
  const [pid, userId] = [turn.projectId, turn.userId];
  const planning = createPlanningService(database);
  const commit = <O>(
    key: string,
    fn: (db: DbExecutor) => Promise<TurnActionResult<O>>,
    forbidden?: string,
  ) => commitTurnNotice(database, turn, key, signal, fn, forbidden);
  const def = <T extends z.ZodType>(
    description: string,
    inputSchema: T,
    run: (args: z.output<T>) => Promise<unknown>,
  ): ModelToolDef => ({
    description,
    inputSchema,
    execute: async (raw) => {
      signal.throwIfAborted();
      await input.authorize();
      return run(inputSchema.parse(raw ?? {}));
    },
  });
  const requireDev = async (msg: string) => {
    if (!input.requireDevelopment) throw new CommandError("forbidden", msg);
    await input.requireDevelopment();
  };

  const tools: Record<string, ModelToolDef> = {
    readWorkerStatus: def(
      "Read the current execution status of a Ticket's Worker (active Change, latest build turn, verification and independent review state). Read-only.",
      z.strictObject({ ticketId: z.uuid() }),
      async ({ ticketId }) => {
        const developer = (await input.canDevelop?.()) ?? false;
        const row = await loadTicket(database.db, pid, ticketId);
        const ticketRow = {
          id: row.id,
          title: row.title,
          state: row.state,
          updatedAt: row.updatedAt,
        };
        input.observedTicket?.(row.id);
        const observedAt = new Date().toISOString();
        if (!hasStartedWorker(row)) return { ticket: ticketRow, worker: null, observedAt };
        const liveRun = activeRuns.byChange(row.id) ?? activeRuns.byTicket(row.id);
        const { latestVerification: lv, latestReview: lr } = await readLatestChangeChecks(
          database.db,
          row.id,
        );
        return {
          ticket: ticketRow,
          worker: {
            changeId: row.id,
            state: row.deliveryState ?? "building",
            ...(developer ? { branchName: row.branchName, baseSha: row.baseSha } : {}),
            failure: row.deliveryError,
            createdAt: row.createdAt,
            latestTurn: liveRun
              ? {
                  id: liveRun.id,
                  state: "running",
                  summary: null,
                  updatedAt: new Date(liveRun.startedAt).toISOString(),
                }
              : null,
            latestVerification: lv
              ? {
                  state: lv.state,
                  ...(developer ? { commitSha: lv.commitSha } : {}),
                  completedAt: lv.completedAt?.toISOString() ?? null,
                }
              : null,
            latestReview: lr
              ? {
                  id: lr.reviewID,
                  state: lr.state,
                  completedAt: lr.completedAt?.toISOString() ?? null,
                }
              : null,
          },
          observedAt,
        };
      },
    ),
    readProjectReleases: def(
      "Read this Project's confirmed releases and version-bump suggestions to help prepare a release. Read-only.",
      z.strictObject({}),
      async () => {
        const { releases, lastPublishedVersion } = await readProjectReleasesSummary(
          database.db,
          pid,
        );
        return {
          projectId: pid,
          lastPublishedVersion,
          suggestions: versionSuggestions(lastPublishedVersion),
          releases: releases.map((r) => ({
            version: r.version,
            commitSHA: r.commitSha,
            state: r.state,
            publishedAt: r.publishedAt?.toISOString() ?? null,
          })),
          humanConfirmationRequired: true,
          observedAt: new Date().toISOString(),
        };
      },
    ),
  };
  if (!isPersonalPlanChat(turn)) return tools;

  const createTicket = createKabiroTicketCommand(database);
  Object.assign(tools, {
    createTicket: def(
      "Create a planning Ticket in this Project only when the human explicitly asks to create it. Default to Requirements, Ideas only when requested.",
      createTicketSchema,
      async (args) => {
        const created = await createTicket(turn.id, args, signal);
        input.created?.(created.id);
        return created;
      },
    ),
    createEpic: def(
      "Create an Epic in this Project only when the human explicitly asks to create one.",
      z.strictObject({
        key: actionKey,
        title: titleSchema,
        description: descSchema.default(""),
        parentId: z.uuid().nullable().optional(),
      }),
      async (args) => {
        const created = await planning.createEpic(userId, {
          id: deterministicUuid(`kabiro-epic:${turn.id}:${args.key}`),
          projectId: pid,
          parentId: args.parentId ?? null,
          title: args.title,
          description: args.description,
        });
        return commit(
          args.key,
          async () => ({
            kind: "create-epic",
            outcome: {
              id: created.id,
              projectId: created.projectId,
              title: created.title,
              parentId: created.parentId,
            },
            body: `Created Epic **${escMd(created.title)}**.[^1]`,
            citations: cite("epic", created.id, created.title),
          }),
          "Epic creation requires an active personal Project chat.",
        );
      },
    ),
    assignEpic: def(
      "Assign or unassign a Ticket's Epic in this Project only when the human explicitly asks.",
      z.strictObject({ key: actionKey, ticketId: z.uuid(), epicId: z.uuid().nullable() }),
      async (args) => {
        const target = await loadTicket(database.db, pid, args.ticketId);
        const epicTitle = args.epicId
          ? (await loadEpic(database.db, pid, args.epicId)).title
          : null;
        await planning.assignTicketEpic(userId, {
          projectId: pid,
          ticketId: target.id,
          epicId: args.epicId,
          expectedVersion: target.version,
        });
        input.observedTicket?.(target.id);
        return commit(
          args.key,
          async () => ({
            kind: "assign-epic",
            outcome: { ticketId: target.id, title: target.title, epicId: args.epicId, epicTitle },
            body: epicTitle
              ? `Assigned **${escMd(target.title)}** to Epic **${escMd(epicTitle)}**.[^1]`
              : `Removed **${escMd(target.title)}** from its Epic.[^1]`,
            citations: cite("ticket", target.id, target.title),
          }),
          "Epic assignment requires an active personal Project chat.",
        );
      },
    ),
    updateTicket: def(
      "Update a planning Ticket's title, description, or stage (ideas/requirements) only when the human explicitly asks.",
      z
        .strictObject({
          key: actionKey,
          ticketId: z.uuid(),
          title: titleSchema.optional(),
          description: descSchema.optional(),
          stage: stageSchema.optional(),
        })
        .refine(
          (v) => v.title !== undefined || v.description !== undefined || v.stage !== undefined,
          { message: "Provide at least one field to update (title, description, or stage)." },
        ),
      async (args) => {
        const outcome = await commit(
          args.key,
          async (db) => {
            const target = await loadTicket(db, pid, args.ticketId);
            if (target.state !== "inbox" && target.state !== "ready")
              throw new CommandError(
                "conflict",
                "Only planning Tickets in Ideas or Requirements can be updated directly.",
              );
            const nextTitle = args.title ?? target.title;
            const nextState =
              args.stage === "ideas"
                ? "inbox"
                : args.stage === "requirements"
                  ? "ready"
                  : target.state;
            await db
              .update(ticket)
              .set({
                title: nextTitle,
                description: args.description ?? target.description,
                state: nextState,
                version: expression`${ticket.version} + 1`,
                updatedAt: expression`now()`,
              })
              .where(and(eq(ticket.id, target.id), eq(ticket.projectId, pid)));
            await notifyInvalidation(
              db,
              ticketInvalidationEvents({
                projectId: pid,
                ticketId: target.id,
                planning: true,
                conversation: true,
              }),
            );
            return {
              kind: "update-ticket",
              outcome: { id: target.id, projectId: pid, title: nextTitle, state: nextState },
              body: `Updated planning Ticket **${escMd(nextTitle)}**.[^1]`,
              citations: cite("ticket", target.id, nextTitle),
            };
          },
          "Ticket updates require an active personal Project chat.",
        );
        input.observedTicket?.(outcome.id);
        return outcome;
      },
    ),
    openView: def(
      "Open a Kabiro view in the human's browser (board, ticket, epic, wiki, ide, preview, settings; optional split).",
      z.strictObject({
        key: actionKey,
        target: z.enum(["board", "ticket", "epic", "wiki", "ide", "preview", "settings"]),
        id: z.uuid().optional(),
        split: z.boolean().optional(),
      }),
      (args) =>
        commit(
          args.key,
          async (db) => {
            if (args.target === "ticket") {
              if (!args.id) throw new CommandError("invalid", "Opening a Ticket requires its id.");
              await loadTicket(db, pid, args.id);
            } else if (args.target === "epic") {
              if (!args.id) throw new CommandError("invalid", "Opening an Epic requires its id.");
              await loadEpic(db, pid, args.id);
            }
            return {
              kind: "open-view",
              outcome: {
                target: args.target,
                ...(args.id ? { id: args.id } : {}),
                ...(args.split !== undefined ? { split: args.split } : {}),
              },
              body: `Opening ${args.target}.`,
              citations: [],
            };
          },
          "Opening views requires an active personal Project chat.",
        ),
    ),
  });
  if (!coordinator) return tools;

  tools["routeToWorker"] = def(
    "Forward explicit human follow-up instructions to a Ticket's active Coding Worker (or record a note on its planning thread).",
    z.strictObject({
      key: actionKey,
      ticketId: z.uuid(),
      instruction: z.string().trim().min(1).max(4_000),
    }),
    async (parsed) => {
      const target = await loadTicket(
        database.db,
        pid,
        parsed.ticketId,
        "Target Ticket not found in this Project.",
      );
      input.observedTicket?.(target.id);
      if (hasActiveWorker(target)) {
        await requireDev("Developer access is required to steer a build Worker.");
        const commandId = deterministicUuid(`kabiro-route:${turn.id}:${parsed.key}`);
        await coordinator.promptWorker(target.id, parsed.instruction, userId, commandId);
        return commit(parsed.key, async () => ({
          kind: "route-to-worker",
          outcome: {
            routedTo: "build-worker",
            ticketId: target.id,
            title: target.title,
            changeId: target.id,
            commandId,
          },
          body: `Forwarded instruction to **${escMd(target.title)}** worker.[^1]`,
          citations: cite("ticket", target.id, target.title),
        }));
      }
      return commit(parsed.key, async (db) => {
        const conv = await ensureConversationIn(db, pid, target.id, userId);
        await appendConversationEntry(db, conv.id, {
          kind: "user-message",
          actor: "user",
          mode: conv.mode,
          body: parsed.instruction,
          payload: { routedFromOrchestrator: { turnId: turn.id, key: parsed.key } },
          citations: [],
          inReplyToEntryId: null,
          requirementRevisionId: null,
        });
        return {
          kind: "route-to-ticket",
          outcome: { routedTo: "ticket-planning-thread", ticketId: target.id, title: target.title },
          body: `Added note to **${escMd(target.title)}** thread.[^1]`,
          citations: cite("ticket", target.id, target.title),
        };
      });
    },
  );
  tools["stopWorker"] = def(
    "Request stop for a Ticket's active Coding Worker ONLY when the human explicitly asks to stop or cancel that worker's current run.",
    z.strictObject({
      key: actionKey,
      ticketId: z.uuid(),
      reason: z.string().trim().max(300).optional(),
    }),
    async (parsed) => {
      await requireDev("Developer access is required to stop a Worker.");
      const target = await loadTicket(database.db, pid, parsed.ticketId);
      if (!hasActiveWorker(target))
        throw new CommandError("not-found", "No active Coding Worker found for that Ticket.");
      input.observedTicket?.(target.id);
      await coordinator.stopWorker(target.id);
      return commit(parsed.key, async () => ({
        kind: "stop-worker",
        outcome: { stopped: true, ticketId: target.id, title: target.title, changeId: target.id },
        body: `Requested stop for **${escMd(target.title)}** worker.[^1]`,
        citations: cite("ticket", target.id, target.title),
      }));
    },
  );
  return tools;
}
