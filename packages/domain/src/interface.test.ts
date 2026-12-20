import { expect, test } from "bun:test";
import * as I from "./interface";

type BoardIn = Parameters<typeof I.ticketBoardStage>[0];
type Stage = ReturnType<typeof I.ticketBoardStage>;
type PresenceIn = Parameters<typeof I.workspacePresence>[0];

const act = (o: Partial<BoardIn> = {}): BoardIn => ({
  ticketState: "in-progress",
  changeState: "active",
  ...o,
});
const rv = (o: Partial<BoardIn>) =>
  act({ verificationState: "succeeded", buildTurnPurpose: "review", ...o });
const sc = (o: Partial<BoardIn>) =>
  act({ buildTurnState: "pending", implementationState: "stopped", ...o });

test.each<[BoardIn, Stage, string | undefined]>([
  [{ ticketState: "inbox" }, "ideas", undefined],
  [{ ticketState: "ready" }, "requirements", "Requirements"],
  [act(), "implementation", "Implementation"],
  [act({ verificationState: "running" }), "review", "Verification running"],
  [act({ verificationState: "failed" }), "implementation", undefined],
  [{ ticketState: "done", changeState: "delivered" }, "history", "Delivered"],
  [{ ticketState: "cancelled", changeState: "cancelled" }, "history", "Cancelled"],
  [act({ changeState: "cancelled" }), "history", "Cancelled"],
  [act({ changeState: "delivered" }), "history", "Delivered"],
  [
    act({ changeState: "cancelling", verificationState: "succeeded" }),
    "implementation",
    "Cancelling",
  ],
  [
    act({ changeState: "starting", verificationState: "succeeded" }),
    "implementation",
    "Change starting",
  ],
  [
    act({ changeState: "failed", verificationState: "succeeded" }),
    "implementation",
    "Change failed",
  ],
  [
    rv({ changeState: "failed", buildTurnState: "failed", implementationState: "failed" }),
    "review",
    "Review needs attention",
  ],
  [
    rv({ changeState: "starting", buildTurnState: "pending", implementationState: "starting" }),
    "review",
    "Preparing independent review",
  ],
  [
    rv({ changeState: "starting", buildTurnState: "stopped", implementationState: "stopped" }),
    "review",
    "Review needs attention",
  ],
  [
    act({ buildTurnState: "failed", implementationState: "working" }),
    "implementation",
    "Implementation paused",
  ],
  [act({ buildTurnState: "stopped", implementationState: "working" }), "implementation", "Stopped"],
  [sc({ changeState: "cancelled" }), "history", "Cancelled"],
  [sc({ changeState: "delivered" }), "history", "Delivered"],
  [sc({ changeState: "delivering" }), "review", "Delivering"],
  [sc({ changeState: "cancelling" }), "implementation", "Cancelling"],
  [sc({ ticketState: "done" }), "history", "Completed"],
  [sc({ ticketState: "cancelled" }), "history", "Cancelled"],
  [
    sc({ verificationState: "succeeded", buildTurnPurpose: "review" }),
    "review",
    "Independent review",
  ],
])("ticketBoardStage & ticketBoardStatus %j -> %s", (inp, st, lb) => {
  expect(I.ticketBoardStage(inp)).toBe(st);
  if (lb) expect(I.ticketBoardStatus(inp)).toBe(lb);
});

test.each<[PresenceIn, string]>([
  [{ runtimeState: "starting", connectionInterrupted: true }, "Workspace reconnecting"],
  [{ runtimeState: "ready", connectionInterrupted: true }, "Workspace reconnecting"],
  [{ runtimeState: "stopped", connectionInterrupted: true }, "Workspace stopped"],
  [
    { changeState: "cancelled", runtimeState: "starting", connectionInterrupted: true },
    "Change cancelled",
  ],
  [{ changeState: "active", runtimeState: "starting" }, "Workspace starting"],
  [{ changeState: "active", runtimeState: "ready" }, "Workspace ready"],
  [{ changeState: "active", runtimeState: "failed" }, "Workspace failed"],
  [{ changeState: "active", runtimeState: "stopped" }, "Workspace stopped"],
  [{ changeState: "active", runtimeState: "paused" }, "Workspace paused"],
  [
    { changeState: "active", runtimeState: "stopped", implementationState: "working" },
    "Workspace stopped",
  ],
  [{ changeState: "active", implementationState: "working" }, "Workspace status unavailable"],
  [
    { changeState: "active", runtimeState: "ready", implementationState: "working" },
    "Implementation running",
  ],
  [
    { changeState: "active", runtimeState: "ready", implementationState: "committed" },
    "Workspace ready",
  ],
  [{ changeState: "active", implementationState: "committed" }, "Workspace status unavailable"],
  [{ changeState: "active", implementationState: "idle" }, "Workspace starts with implementation"],
  [
    { changeState: "delivered", runtimeState: "ready", implementationState: "working" },
    "Delivered",
  ],
  [
    { changeState: "cancelled", runtimeState: "ready", implementationState: "working" },
    "Change cancelled",
  ],
  [
    { changeState: "cancelling", runtimeState: "ready", implementationState: "working" },
    "Change cancelling",
  ],
  [
    { changeState: "delivering", runtimeState: "ready", implementationState: "working" },
    "Delivery in progress",
  ],
  [{ changeState: "starting" }, "Workspace starting"],
  [{ changeState: "failed" }, "Change failed"],
])("workspacePresence(%j) -> %s", (inp, want) => {
  expect(I.workspacePresence(inp)).toBe(want);
});

test("board precedence, epic groups, backgrounds, assistant context, cleanup, and delivery blocker", () => {
  for (const s of ["pending", "dispatching", "running", "failed", "stopped", "completed"]) {
    const inp = rv({
      buildTurnState: s,
      implementationState: s === "completed" ? "committed" : "working",
    });
    expect(I.ticketBoardStage(inp)).toBe("review");
    if (s === "completed") expect(I.ticketBoardStatus(inp)).toBe("Verified");
    expect(I.ticketBoardStatus(inp)).not.toBe("Implementation");
  }
  for (const ts of ["pending", "dispatching", "running"]) {
    const inp = act({ verificationState: "succeeded", buildTurnState: ts });
    expect([I.ticketBoardStage(inp), I.ticketBoardStatus(inp) === "Verified"]).toEqual([
      "implementation",
      false,
    ]);
  }
  for (const imp of ["stopped", "failed"]) {
    for (const ts of ["pending", "dispatching", "running"])
      expect([
        I.ticketBoardStage(act({ buildTurnState: ts, implementationState: imp })),
        I.ticketBoardStatus(act({ buildTurnState: ts, implementationState: imp })),
      ]).toEqual(["implementation", "Implementation"]);
    for (const ts of [undefined, "completed"])
      expect(I.ticketBoardStatus(act({ buildTurnState: ts, implementationState: imp }))).toBe(
        imp === "stopped" ? "Stopped" : "Implementation paused",
      );
  }

  const tk = [
    { id: "one", epicId: "r" },
    { id: "solo", epicId: null },
    { id: "two", epicId: "r" },
    { id: "u", epicId: "h" },
  ] as const;
  const rel = { id: "r", title: "Release" };
  expect(I.boardGroups(tk, [rel])).toEqual([
    { kind: "epic", epic: rel, tickets: [tk[0], tk[2]] },
    { kind: "ticket", ticket: tk[1] },
    { kind: "ticket", ticket: tk[3] },
  ]);
  expect(I.boardGroups([], [rel])).toEqual([]);
  const ep = [
    { id: "r", title: "R", parentId: null },
    { id: "o", title: "O", parentId: "r" },
  ] as const;
  const nt = [
    { id: "c", epicId: "o" },
    { id: "d", epicId: "r" },
    { id: "s", epicId: null },
  ] as const;
  expect(I.boardGroups(nt, ep)).toEqual([
    { kind: "epic", epic: ep[0], tickets: nt.slice(0, 2) },
    { kind: "ticket", ticket: nt[2] },
  ]);

  expect([I.desktopBackgroundKeys.length, new Set(I.desktopBackgroundKeys).size]).toEqual([6, 6]);
  expect(I.desktopBackgroundKeys).toContain(I.defaultDesktopBackgroundKey);
  expect([
    I.isDesktopBackgroundKey("the-harvesters"),
    I.isDesktopBackgroundKey("https://e.com/i.jpg"),
    I.isDesktopBackgroundKey("custom"),
  ]).toEqual([true, false, false]);
  expect([
    I.assistantContext({ ticketChangeId: "c" }),
    I.assistantContext({ ticketChangeId: undefined }),
  ]).toEqual(["build", "plan"]);

  for (const out of [
    I.deliveryCleanupProgress("Delivery cleanup pending"),
    I.deliveryCleanupProgress(undefined, true),
  ]) {
    expect(out).toContain("No action needed");
    expect(out).not.toContain("needs attention");
  }
  for (const e of [
    "Original Actor Delete remains unconfirmed",
    "Delivery cleanup failed",
    "Delivery cleanup pending: Source",
  ])
    expect(I.deliveryCleanupProgress(e)).toContain("cleanup needs attention");
  expect(I.deliveryCleanupProgress(undefined)).toBeUndefined();

  const own = { id: "own", mergeState: "pending" };
  const oth = (id: string, mergeState?: string, promotionState?: string) => ({
    id,
    ticketId: `ticket-${id}`,
    mergeState,
    promotionState,
  });
  expect([
    I.deliveryBlocker(own, [oth("a", "succeeded", "succeeded")]),
    I.deliveryBlocker(own, [oth("a", "failed")]),
    I.deliveryBlocker(own, [oth("a"), oth("own", "pending")]),
    I.deliveryBlocker(own, [oth("a", "executing")]),
    I.deliveryBlocker(own, [oth("a", "executing"), oth("b", "succeeded", "failed")]),
    I.deliveryBlocker({ id: "own", mergeState: "executing" }, [oth("a", "executing")]),
  ]).toEqual([
    undefined,
    undefined,
    undefined,
    { ticketId: "ticket-a", reason: "in-progress" },
    { ticketId: "ticket-b", reason: "promotion-failed" },
    undefined,
  ]);
});
