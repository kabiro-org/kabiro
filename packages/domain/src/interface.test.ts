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
  [
    act({ changeState: "cancelling", verificationState: "succeeded" }),
    "implementation",
    "Cancelling",
  ],
  [
    rv({ changeState: "starting", buildTurnState: "pending" }),
    "review",
    "Preparing independent review",
  ],
  [rv({ changeState: "failed", buildTurnState: "failed" }), "review", "Review needs attention"],
  [rv({ buildTurnState: "completed", implementationState: "committed" }), "review", "Verified"],
  [
    act({ buildTurnState: "failed", implementationState: "working" }),
    "implementation",
    "Implementation paused",
  ],
  [act({ buildTurnState: "stopped", implementationState: "working" }), "implementation", "Stopped"],
  [
    act({ buildTurnState: "running", implementationState: "stopped" }),
    "implementation",
    "Implementation",
  ],
])("board stage/status precedence %j -> %s", (inp, stage, label) => {
  expect([I.ticketBoardStage(inp), I.ticketBoardStatus(inp)]).toEqual([stage, label]);
});

test("workspacePresence, epic hierarchy grouping, and delivery blocker invariants", () => {
  for (const [inp, want] of [
    [{ runtimeState: "ready", connectionInterrupted: true }, "Workspace reconnecting"],
    [
      { changeState: "cancelled", runtimeState: "starting", connectionInterrupted: true },
      "Change cancelled",
    ],
    [
      { changeState: "active", runtimeState: "stopped", implementationState: "working" },
      "Workspace stopped",
    ],
    [
      { changeState: "active", runtimeState: "ready", implementationState: "working" },
      "Implementation running",
    ],
    [{ changeState: "active", implementationState: "working" }, "Workspace status unavailable"],
    [
      { changeState: "delivered", runtimeState: "ready", implementationState: "working" },
      "Delivered",
    ],
  ] as const)
    expect(I.workspacePresence(inp)).toBe(want);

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
