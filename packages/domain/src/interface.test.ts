import * as B from "./interface";
import {
  assistantContext,
  boardGroups,
  deliveryBlocker,
  ticketBoardStage,
  ticketBoardStatus,
  ticketProgress,
  type TicketProgressInput,
  workspacePresence,
} from "./interface";
import { expect, test } from "bun:test";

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

type In = Partial<TicketProgressInput>;

const sub: TicketProgressInput = {
  ticketState: "in-progress",
  changeState: "active",
  implementationState: "committed",
};

const tp = (o: In = {}) => ticketProgress({ ...sub, ...o });

const has = (t: string, ...ps: string[]) => {
  for (const s of ps) expect(t).toContain(s);
};

const lacks = (t: string, ...ps: string[]) => {
  for (const s of ps) expect(t).not.toContain(s);
};

const chkProgress = (o: In, want: string) => has(tp(o), want);

const vf = (k: string, o: In = {}): In => ({
  verificationState: "failed",
  verificationFailureKind: k,
  ...o,
});

const vp = (reviewState: string, o: In = {}): In => ({
  verificationState: "succeeded",
  reviewState,
  ...o,
});

test("ticket progress precedence, verification waits, saved states, cleanup, and delivery queue", () => {
  const unfin = ticketProgress({
    ticketState: "ready",
    technicalPlanningOutstanding: true,
    planning: false,
  });
  has(unfin, "Technical planning is unfinished");
  lacks(unfin, "in progress");
  const wait = ticketProgress({ ticketState: "ready", awaitingAnswer: true });
  has(wait, "waiting for your answer");
  lacks(wait, "Confirm the scope with Implement");
  has(
    ticketProgress({
      ticketState: "ready",
      awaitingAnswer: true,
      technicalPlanningOutstanding: true,
    }),
    "waiting for your answer",
  );
  has(tp({ changeState: "failed", turnState: "failed" }), "Coding conversation", "Retry");

  const runMsg =
    "The approved requirements are being implemented. Checks and independent review follow submission. No action needed.";
  const prepMsg =
    "Kabiro is preparing the implementation. Approved requirements and existing code are retained. No action needed.";
  const bld = { building: true, preparing: true };
  for (const imp of ["stopped", "failed"] as const) {
    for (const ts of ["pending", "dispatching", "running"] as const)
      expect(
        tp({
          implementationState: imp,
          turnState: ts,
          building: true,
          preparing: ts !== "running",
        }),
      ).toBe(ts === "running" ? runMsg : prepMsg);
    for (const ts of [undefined, "completed"])
      chkProgress(
        { ...bld, implementationState: imp, turnState: ts },
        imp === "stopped" ? "Implementation is stopped" : "Implementation could not finish",
      );
    chkProgress(
      {
        ...bld,
        ...vp("failed"),
        implementationState: imp,
        turnPurpose: "review",
        turnState: "failed",
      },
      "independent review is incomplete",
    );
  }
  const stale = [
    ["stopped", "Implementation is stopped"],
    ["failed", "Implementation could not finish"],
    ["uncertain", "outcome is unconfirmed"],
  ] as const;
  for (const [ts, msg] of stale)
    for (const imp of ["working", "waiting", "stopped", "failed"])
      chkProgress({ ...bld, turnState: ts, implementationState: imp }, msg);

  for (const cs of ["cancelled", "cancelling", "delivering", "delivered"] as const) {
    const inp = { ...sub, ...bld, changeState: cs, turnState: "pending" };
    expect(ticketProgress(inp)).toBe(ticketProgress({ ...inp, building: false, preparing: false }));
    lacks(ticketProgress(inp), "preparing the implementation");
  }
  chkProgress(
    { ticketState: "cancelled", turnState: "pending", building: true },
    "Work was cancelled",
  );
  const rf = tp({
    ...vp("failed"),
    changeState: "failed",
    implementationState: "failed",
    turnState: "failed",
    turnPurpose: "review",
  });
  has(rf, "Review preparation failed", "Retry review", "without repeating implementation");
  lacks(rf, "Implementation could not finish");

  for (const vs of ["pending", "runner-starting"]) {
    const t = tp({ verificationState: vs });
    has(t, "preparing fresh checks");
    lacks(t, "running fresh checks", "No action needed");
    expect(tp({ verificationState: vs, verificationComputeWait: true })).toBe(
      "Checks will start automatically when capacity is available. No action needed.",
    );
  }
  const byK = (k: keyof In, vs: string): In[] => vs.split(" ").map((v) => ({ [k]: v }));
  const blocks: In[] = [
    { verificationPreparationFailure: "Image" },
    { checksPaused: true },
    { checksRetryable: true },
    vf("execution-failed"),
    vf("check-failed"),
    vp("passed", { canDevelop: true }),
    { ticketState: "cancelled" },
    { correctionState: "running" },
    { building: true },
    ...byK("verificationState", "running cancelled"),
    ...byK("implementationState", "working waiting"),
    ...byK("turnState", "failed stopped uncertain"),
    ...byK("changeState", "failed cancelling cancelled delivering delivered starting"),
    ...byK("reviewState", "failed incomplete pending running passed"),
  ];
  for (const s of blocks) {
    const base = { ...sub, verificationState: "runner-starting", ...s };
    const t = ticketProgress({ ...base, verificationComputeWait: true });
    expect(t).toBe(ticketProgress({ ...base, verificationComputeWait: false }));
    lacks(t, "when capacity is available");
  }
  const prep: In = { verificationState: "runner-starting", verificationPreparationFailure: "Cap" };
  has(tp(prep), "Check preparation needs attention");
  lacks(tp(prep), "running fresh checks", "verification check failed");
  chkProgress({ ...prep, verificationState: "running" }, "running fresh checks");
  lacks(tp({ ...prep, ...vp("passed") }), "preparation");

  const rows: [In, string][] = [
    [{ verificationState: "running" }, "running fresh checks"],
    [vp("running"), "Independent review"],
    [vf("execution-failed"), "runner or job setup"],
    [vf("execution-failed", { checksRetryable: true }), "Fix its setup, then Retry checks"],
    [vf("cancelled"), "no application defect"],
    [vf("skipped"), "no code correction"],
    [vf("unavailable"), "diagnosis is unavailable"],
    [{ verificationState: "failed", correctionState: "running" }, "Automatic correction"],
    [vp("incomplete"), "explicitly retrying review"],
    [vp("passed", { threads: 1 }), "resolve the open Threads"],
    [vp("passed", { canDevelop: true }), "approve Delivery"],
    [vp("passed", { canDevelop: false }), "A developer"],
    [{ turnState: "uncertain", building: true }, "has not replayed"],
    [{ checksPaused: true }, "without repeating implementation"],
    [{ implementationState: "working", building: true }, "being implemented"],
    [{ implementationState: "waiting", building: true }, "needs an answer"],
    [{ changeState: "delivering" }, "existing Staging Preview"],
    [{ changeState: "delivering", promotionState: "failed" }, "merged, but Main Preview failed"],
    [{ changeState: "delivered", cleanupError: "r" }, "cleanup needs attention"],
  ];
  for (const [o, want] of rows) chkProgress(o, want);
  has(ticketProgress({ ticketState: "ready" }), "Requirements are saved");
  has(ticketProgress({ ticketState: "ready", planning: true }), "Planning is in progress");
  const unsub = tp(vp("passed", { implementationState: "working" }));
  has(unsub, "not submitted");
  lacks(unsub, "approve Delivery");
  chkProgress(
    vf("check-failed", {
      verificationSummary: "Verification failed in Project checks: Validate invoice.",
      correctionState: "running",
    }),
    "Validate invoice. Automatic correction",
  );

  const del = (cleanupError?: string, cleanupPending?: boolean) =>
    ticketProgress({ ticketState: "done", changeState: "delivered", cleanupError, cleanupPending });
  const pend = del("Delivery cleanup pending");
  has(pend, "Delivery is complete", "cleaning up temporary resources", "No action needed");
  lacks(pend, "needs attention");
  const pendFlag = del(undefined, true);
  has(pendFlag, "Delivery is complete", "cleaning up temporary resources", "No action needed");
  lacks(pendFlag, "needs attention");
  for (const e of [
    "Original Actor Delete remains unconfirmed",
    "Delivery cleanup failed",
    "Delivery cleanup pending: Source",
  ]) {
    const t = del(e);
    has(t, "cleanup needs attention", "delivered version is retained");
    lacks(t, "No action needed");
  }
  has(del(), "delivered to Staging");
  lacks(del(), "cleaning up", "needs attention");

  const q = (o: In) => tp({ changeState: "delivering", ...o });
  const paused = q({ deliveryBlock: { title: "Export invoices", reason: "promotion-failed" } });
  has(paused, 'Waiting for "Export invoices"', "Delivery is paused");
  lacks(paused, "Delivery is in progress");
  has(q({ deliveryBlock: { title: "A", reason: "merge-unconfirmed" } }), "unconfirmed");
  const busy = q({ deliveryBlock: { title: "A", reason: "in-progress" } });
  has(busy, "one at a time");
  lacks(busy, "paused");
  expect(
    q({ deliveryBlock: { title: "x".repeat(200), reason: "in-progress" } }).length,
  ).toBeLessThan(260);
  has(
    q({ promotionState: "failed", deliveryBlock: { title: "A", reason: "in-progress" } }),
    "retry Main Preview",
  );

  const own = { id: "own", mergeState: "pending" };
  const oth = (id: string, mergeState?: string, promotionState?: string) => ({
    id,
    ticketId: `ticket-${id}`,
    mergeState,
    promotionState,
  });
  expect([
    deliveryBlocker(own, [oth("a", "succeeded", "succeeded")]),
    deliveryBlocker(own, [oth("a", "failed")]),
    deliveryBlocker(own, [oth("a"), oth("own", "pending")]),
    deliveryBlocker(own, [oth("a", "executing")]),
    deliveryBlocker(own, [oth("a", "executing"), oth("b", "succeeded", "failed")]),
    deliveryBlocker(own, [oth("a", "ambiguous")])?.reason,
    deliveryBlocker({ id: "own", mergeState: "executing" }, [oth("a", "executing")]),
  ]).toEqual([
    undefined,
    undefined,
    undefined,
    { ticketId: "ticket-a", reason: "in-progress" },
    { ticketId: "ticket-b", reason: "promotion-failed" },
    "merge-unconfirmed",
    undefined,
  ]);
});
