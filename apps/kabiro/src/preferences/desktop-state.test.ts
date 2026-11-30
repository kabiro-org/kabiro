import { describe, expect, mock, test } from "bun:test";
import type postgres from "postgres";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { desktopStateSchema } from "./contracts";
import { createDesktopStateController } from "./desktop-state";

describe("desktop-state contracts & controller", () => {
  test("validates persisted desktop state bounds", () => {
    const ticketId = crypto.randomUUID();
    expect(
      desktopStateSchema.parse({
        chatOpen: true,
        activeThreadTicketId: ticketId,
        completedReceipts: [
          {
            id: "question:1",
            ticketId,
            ref: "TCK-123456",
            label: "TCK-123456 · Auth flow",
            completedAt: "2026-11-29T10:00:00.000Z",
          },
        ],
      }),
    ).toMatchObject({ chatOpen: true, activeThreadTicketId: ticketId });

    expect(() =>
      desktopStateSchema.parse({
        chatOpen: false,
        activeThreadTicketId: null,
        completedReceipts: Array.from({ length: 13 }, (_, index) => ({
          id: `r-${index}`,
          label: `Receipt ${index}`,
          completedAt: "2026-11-29T10:00:00.000Z",
        })),
      }),
    ).toThrow();
  });

  test("returns defaults when no row is saved and reads persisted state when present", async () => {
    const userID = crypto.randomUUID();
    const projectID = crypto.randomUUID();
    const ticketID = crypto.randomUUID();
    let stored: unknown[][] = [];
    const client = {
      unsafe() {
        return { values: async () => stored };
      },
    } as unknown as postgres.Sql;
    const access = { requireProject: mock(async () => {}) };
    const controller = createDesktopStateController(
      { db: drizzleTransaction(client) } as ReturnType<typeof createDatabase>,
      access as never,
    );

    expect(await controller.get(userID, projectID)).toEqual({
      chatOpen: false,
      activeThreadTicketId: null,
      completedReceipts: [],
    });

    stored = [
      [
        true,
        ticketID,
        [
          {
            id: "q-1",
            ticketId: ticketID,
            ref: "TCK-ABCDEF",
            label: "TCK-ABCDEF · Answered",
            completedAt: "2026-11-29T10:00:00.000Z",
          },
        ],
      ],
    ];
    expect(await controller.get(userID, projectID)).toEqual({
      chatOpen: true,
      activeThreadTicketId: ticketID,
      completedReceipts: [
        {
          id: "q-1",
          ticketId: ticketID,
          ref: "TCK-ABCDEF",
          label: "TCK-ABCDEF · Answered",
          completedAt: "2026-11-29T10:00:00.000Z",
        },
      ],
    });
    expect(access.requireProject).toHaveBeenCalledTimes(2);
  });

  test("clears activeThreadTicketId on save when the ticket is not active in the project", async () => {
    const userID = crypto.randomUUID();
    const projectID = crypto.randomUUID();
    const foreignTicketID = crypto.randomUUID();
    const calls: Array<{ query: string; params: unknown[] }> = [];
    const client = {
      unsafe(query: string, params: unknown[]) {
        calls.push({ query, params });
        if (query.includes('from "kabiro"."ticket"')) {
          return { values: async () => [] };
        }
        return { values: async () => [[true, null, []]] };
      },
    } as unknown as postgres.Sql;
    const access = { requireProject: mock(async () => {}) };
    const controller = createDesktopStateController(
      { db: drizzleTransaction(client) } as ReturnType<typeof createDatabase>,
      access as never,
    );

    const saved = await controller.save(userID, projectID, {
      chatOpen: true,
      activeThreadTicketId: foreignTicketID,
      completedReceipts: [],
    });
    expect(saved).toEqual({
      chatOpen: true,
      activeThreadTicketId: null,
      completedReceipts: [],
    });
    expect(
      calls.some((call) => call.query.includes('insert into "kabiro"."user_desktop_state"')),
    ).toBe(true);
  });
});
