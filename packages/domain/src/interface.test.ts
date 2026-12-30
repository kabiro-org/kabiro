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

test.each<[BoardIn, ReturnType<typeof I.ticketBoardStage>, I.TicketBoardStatusCode]>([
  [{ ticketState: "inbox" }, "ideas", "idea"],
  [{ ticketState: "ready" }, "requirements", "requirements"],
  [act(), "implementation", "implementation"],
  [act({ verificationState: "pending" }), "implementation", "verification-pending"],
  [act({ verificationState: "runner-starting" }), "implementation", "verification-starting"],
  [act({ verificationState: "running" }), "implementation", "verification-running"],
  [act({ verificationState: "failed" }), "implementation", "verification-failed"],
  [act({ verificationState: "succeeded" }), "review", "verified"],
  [
    act({ verificationState: "succeeded", buildTurnState: "running" }),
    "implementation",
    "implementation",
  ],
  [act({ changeState: "delivered" }), "history", "delivered"],
  [act({ changeState: "cancelled" }), "history", "cancelled"],
  [act({ changeState: "delivering", buildTurnState: "pending" }), "review", "delivering"],
  [rv({ buildTurnState: "pending" }), "review", "independent-review"],
  [rv({ changeState: "failed", buildTurnState: "failed" }), "review", "review-needs-attention"],
  [act({ changeState: "failed" }), "implementation", "change-failed"],
  [rv({ buildTurnState: "completed" }), "review", "verified"],
  [act({ buildTurnState: "failed" }), "implementation", "implementation-paused"],
  [act({ buildTurnState: "stopped" }), "implementation", "stopped"],
  [act({ buildTurnState: "running" }), "implementation", "implementation"],
])("board stage/status precedence %j -> %s", (inp, stage, code) => {
  expect([I.ticketBoardStage(inp), I.ticketBoardStatusCode(inp)]).toEqual([stage, code]);
});

test("epic hierarchy grouping", () => {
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
});
