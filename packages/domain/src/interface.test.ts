import { expect, test } from "bun:test";
import * as I from "./interface";

type BoardIn = Parameters<typeof I.ticketBoardStage>[0];
const act = (o: Partial<BoardIn> = {}): BoardIn => ({
  ticketState: "in-progress",
  changeState: "active",
  ...o,
});
const rv = (o: Partial<BoardIn>) =>
  act({ verificationState: "succeeded", buildTurnPurpose: "review", ...o });

test.each<[BoardIn, ReturnType<typeof I.ticketBoardStage>, string]>([
  [{ ticketState: "inbox" }, "ideas", "Idea"],
  [{ ticketState: "ready" }, "requirements", "Requirements"],
  [act(), "implementation", "Implementation"],
  [act({ verificationState: "running" }), "review", "Verification running"],
  [
    act({ verificationState: "succeeded", buildTurnState: "running" }),
    "implementation",
    "Implementation",
  ],
  [act({ changeState: "delivered" }), "history", "Delivered"],
  [act({ changeState: "cancelled" }), "history", "Cancelled"],
  [act({ changeState: "delivering", buildTurnState: "pending" }), "review", "Delivering"],
  [rv({ buildTurnState: "pending" }), "review", "Independent review"],
  [rv({ changeState: "failed", buildTurnState: "failed" }), "review", "Review needs attention"],
  [act({ changeState: "failed" }), "implementation", "Change failed"],
  [rv({ buildTurnState: "completed" }), "review", "Verified"],
  [act({ buildTurnState: "failed" }), "implementation", "Implementation paused"],
  [act({ buildTurnState: "stopped" }), "implementation", "Stopped"],
  [act({ buildTurnState: "running" }), "implementation", "Implementation"],
])("board stage/status precedence %j -> %s", (inp, stage, label) => {
  expect([I.ticketBoardStage(inp), I.ticketBoardStatus(inp)]).toEqual([stage, label]);
});

test("epic hierarchy grouping and delivery blocker invariants", () => {
  const ep = [
    { id: "r", title: "R", parentId: null },
    { id: "o", title: "O", parentId: "r" },
  ] as const;
  const nt = [
    { id: "c", epicId: "o" },
    { id: "d", epicId: "r" },
    { id: "s", epicId: null },
    { id: "u", epicId: "missing" },
  ] as const;
  expect(I.boardGroups(nt, ep)).toEqual([
    { kind: "epic", epic: ep[0], tickets: [nt[0], nt[1]] },
    { kind: "ticket", ticket: nt[2] },
    { kind: "ticket", ticket: nt[3] },
  ]);

  const oth = (id: string, deliveryState?: string) => ({ id, deliveryState });
  expect([
    I.deliveryBlocker({ id: "own", deliveryState: "ready" }, [oth("a", "delivering")]),
    I.deliveryBlocker({ id: "own", deliveryState: "ready" }, [oth("own", "delivering")]),
    I.deliveryBlocker({ id: "own", deliveryState: "delivered" }, [oth("a", "delivering")]),
  ]).toEqual([{ ticketId: "a", reason: "in-progress" }, undefined, undefined]);
});
