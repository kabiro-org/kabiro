import { expect, test } from "bun:test";
import { assistantContext } from "./assistant-context";
import * as B from "./background";
import { boardGroups } from "./board-groups";
import { ticketBoardStage, ticketBoardStatus } from "./ticket-board";
import { workspacePresence } from "./workspace-presence";

type BoardIn = Parameters<typeof ticketBoardStage>[0];
const act = (o: Partial<BoardIn> = {}): BoardIn => ({
  ticketState: "in-progress",
  changeState: "active",
  ...o,
});
const chk = (inp: BoardIn, st: ReturnType<typeof ticketBoardStage>, lb?: string) => {
  expect(ticketBoardStage(inp)).toBe(st);
  if (lb) expect(ticketBoardStatus(inp)).toBe(lb);
};

test("ticket board, groups, workspace presence, backgrounds, and assistant context", () => {
  chk({ ticketState: "inbox" }, "ideas");
  chk({ ticketState: "ready" }, "requirements", "Requirements");
  chk(act(), "implementation", "Implementation");
  chk(act({ verificationState: "running" }), "review", "Verification running");
  chk(act({ verificationState: "failed" }), "implementation");
  chk({ ticketState: "done", changeState: "delivered" }, "history", "Delivered");
  chk({ ticketState: "cancelled", changeState: "cancelled" }, "history", "Cancelled");
  chk(act({ changeState: "cancelled" }), "history", "Cancelled");
  chk(act({ changeState: "delivered" }), "history", "Delivered");
  const chS = [
    ["cancelling", "Cancelling"],
    ["starting", "Change starting"],
    ["failed", "Change failed"],
  ] as const;
  for (const [cs, lb] of chS)
    chk(act({ changeState: cs, verificationState: "succeeded" }), "implementation", lb);

  const rv = (o: Partial<BoardIn>) =>
    act({ verificationState: "succeeded", buildTurnPurpose: "review", ...o });
  chk(
    rv({ changeState: "failed", buildTurnState: "failed", implementationState: "failed" }),
    "review",
    "Review needs attention",
  );
  chk(
    rv({ changeState: "starting", buildTurnState: "pending", implementationState: "starting" }),
    "review",
    "Preparing independent review",
  );
  chk(
    rv({ changeState: "starting", buildTurnState: "stopped", implementationState: "stopped" }),
    "review",
    "Review needs attention",
  );
  for (const s of "pending dispatching running failed stopped completed".split(" ")) {
    const inp = rv({
      buildTurnState: s,
      implementationState: s === "completed" ? "committed" : "working",
    });
    chk(inp, "review", s === "completed" ? "Verified" : undefined);
    expect(ticketBoardStatus(inp)).not.toBe("Implementation");
  }
  for (const ts of "pending dispatching running uncertain".split(" ")) {
    const inp = act({ verificationState: "succeeded", buildTurnState: ts });
    chk(inp, "implementation");
    expect(ticketBoardStatus(inp)).not.toBe("Verified");
  }
  const lat = [
    ["uncertain", "Needs attention"],
    ["failed", "Implementation paused"],
    ["stopped", "Stopped"],
  ] as const;
  for (const [ts, lb] of lat)
    chk(act({ buildTurnState: ts, implementationState: "working" }), "implementation", lb);
  for (const imp of ["stopped", "failed"]) {
    for (const ts of ["pending", "dispatching", "running"])
      chk(
        act({ buildTurnState: ts, implementationState: imp }),
        "implementation",
        "Implementation",
      );
    for (const ts of [undefined, "completed"])
      chk(
        act({ buildTurnState: ts, implementationState: imp }),
        "implementation",
        imp === "stopped" ? "Stopped" : "Implementation paused",
      );
  }
  const sc = (o: Partial<BoardIn>) =>
    act({ buildTurnState: "pending", implementationState: "stopped", ...o });
  chk(sc({ changeState: "cancelled" }), "history", "Cancelled");
  chk(sc({ changeState: "delivered" }), "history", "Delivered");
  chk(sc({ changeState: "delivering" }), "review", "Delivering");
  chk(sc({ changeState: "cancelling" }), "implementation", "Cancelling");
  chk(sc({ ticketState: "done" }), "history", "Completed");
  chk(sc({ ticketState: "cancelled" }), "history", "Cancelled");
  chk(
    sc({ verificationState: "succeeded", buildTurnPurpose: "review" }),
    "review",
    "Independent review",
  );

  const tk = [
    { id: "one", epicId: "r" },
    { id: "solo", epicId: null },
    { id: "two", epicId: "r" },
    { id: "u", epicId: "h" },
  ] as const;
  const rel = { id: "r", title: "Release" };
  expect(boardGroups(tk, [rel])).toEqual([
    { kind: "epic", epic: rel, tickets: [tk[0], tk[2]] },
    { kind: "ticket", ticket: tk[1] },
    { kind: "ticket", ticket: tk[3] },
  ]);
  expect(boardGroups([], [rel])).toEqual([]);
  const two = boardGroups(
    [
      { id: "1", epicId: "a" },
      { id: "2", epicId: "b" },
    ],
    [
      { id: "a", title: "A" },
      { id: "b", title: "B" },
    ],
  );
  expect(two.map((g) => g.kind)).toEqual(["epic", "epic"]);
  const ep = [
    { id: "r", title: "R", parentId: null },
    { id: "o", title: "O", parentId: "r" },
  ] as const;
  const nt = [
    { id: "c", epicId: "o" },
    { id: "d", epicId: "r" },
    { id: "s", epicId: null },
  ] as const;
  expect(boardGroups(nt, ep)).toEqual([
    { kind: "epic", epic: ep[0], tickets: nt.slice(0, 2) },
    { kind: "ticket", ticket: nt[2] },
  ]);

  const wp = (o: Parameters<typeof workspacePresence>[0], want: string) =>
    expect(workspacePresence(o)).toBe(want);
  wp({ runtimeState: "starting", connectionInterrupted: true }, "Workspace reconnecting");
  wp({ runtimeState: "ready", connectionInterrupted: true }, "Workspace reconnecting");
  wp({ runtimeState: "stopped", connectionInterrupted: true }, "Workspace stopped");
  wp(
    { changeState: "cancelled", runtimeState: "starting", connectionInterrupted: true },
    "Change cancelled",
  );
  const rtRows = [
    ["create-intended", "Workspace starting"],
    ["starting", "Workspace starting"],
    ["ready", "Workspace ready"],
    ["failed", "Workspace failed"],
    ["stop-intended", "Workspace stopping"],
    ["stopping", "Workspace stopping"],
    ["stopped", "Workspace stopped"],
    ["pausing", "Workspace pausing"],
    ["paused", "Workspace paused"],
    ["resuming", "Workspace resuming"],
  ] as const;
  for (const [rs, lb] of rtRows) wp({ changeState: "active", runtimeState: rs }, lb);
  const awp = (o: Parameters<typeof workspacePresence>[0], w: string) =>
    wp({ changeState: "active", ...o }, w);
  awp({ runtimeState: "stopped", implementationState: "working" }, "Workspace stopped");
  awp({ implementationState: "working" }, "Workspace status unavailable");
  awp({ runtimeState: "ready", implementationState: "working" }, "Implementation running");
  awp({ runtimeState: "ready", implementationState: "committed" }, "Workspace ready");
  awp({ implementationState: "committed" }, "Workspace status unavailable");
  awp({ implementationState: "idle" }, "Workspace starts with implementation");
  const csRows = [
    ["delivered", "Delivered"],
    ["cancelled", "Change cancelled"],
    ["cancelling", "Change cancelling"],
    ["delivering", "Delivery in progress"],
  ] as const;
  for (const [cs, lb] of csRows)
    wp({ changeState: cs, runtimeState: "ready", implementationState: "working" }, lb);
  wp({ changeState: "starting" }, "Workspace starting");
  wp({ changeState: "failed" }, "Change failed");

  expect([B.desktopBackgroundKeys.length, new Set(B.desktopBackgroundKeys).size]).toEqual([6, 6]);
  expect(B.desktopBackgroundKeys).toContain(B.defaultDesktopBackgroundKey);
  for (const k of B.desktopBackgroundKeys) expect(B.isDesktopBackgroundKey(k)).toBe(true);
  expect([
    B.isDesktopBackgroundKey("the-harvesters"),
    B.isDesktopBackgroundKey("https://e.com/i.jpg"),
    B.isDesktopBackgroundKey("custom"),
  ]).toEqual([true, false, false]);
  expect([
    assistantContext({ ticketChangeId: "c" }),
    assistantContext({ ticketChangeId: undefined }),
  ]).toEqual(["build", "plan"]);
});
