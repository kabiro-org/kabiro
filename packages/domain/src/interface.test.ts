import { expect, test } from "bun:test";
import * as B from "./interface";
import {
  assistantContext,
  boardGroups,
  deliveryBlocker,
  type TicketProgressInput,
  ticketBoardStage,
  ticketBoardStatus,
  ticketProgress,
  workspacePresence,
} from "./interface";

type BoardIn = Parameters<typeof ticketBoardStage>[0];
type Stage = ReturnType<typeof ticketBoardStage>;
type PresenceIn = Parameters<typeof workspacePresence>[0];
type In = Partial<TicketProgressInput>;

const act = (o: Partial<BoardIn> = {}): BoardIn => ({
  ticketState: "in-progress",
  changeState: "active",
  ...o,
});
const rv = (o: Partial<BoardIn>) =>
  act({ verificationState: "succeeded", buildTurnPurpose: "review", ...o });
const sc = (o: Partial<BoardIn>) =>
  act({ buildTurnState: "pending", implementationState: "stopped", ...o });

const sub: TicketProgressInput = {
  ticketState: "in-progress",
  changeState: "active",
  implementationState: "committed",
};
const tp = (o: In = {}) => ticketProgress({ ...sub, ...o });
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
const has = (t: string, ...ps: string[]) => {
  for (const s of ps) expect(t).toContain(s);
};
const lacks = (t: string, ...ps: string[]) => {
  for (const s of ps) expect(t).not.toContain(s);
};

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
    act({ buildTurnState: "uncertain", implementationState: "working" }),
    "implementation",
    "Needs attention",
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
])("ticketBoardStage & ticketBoardStatus map %j -> %s", (inp, st, lb) => {
  expect(ticketBoardStage(inp)).toBe(st);
  if (lb) expect(ticketBoardStatus(inp)).toBe(lb);
});

test("ticket board review/turn precedence, groups, backgrounds, and assistant context", () => {
  for (const s of ["pending", "dispatching", "running", "failed", "stopped", "completed"]) {
    const inp = rv({
      buildTurnState: s,
      implementationState: s === "completed" ? "committed" : "working",
    });
    expect(ticketBoardStage(inp)).toBe("review");
    if (s === "completed") expect(ticketBoardStatus(inp)).toBe("Verified");
    expect(ticketBoardStatus(inp)).not.toBe("Implementation");
  }
  for (const ts of ["pending", "dispatching", "running", "uncertain"]) {
    const inp = act({ verificationState: "succeeded", buildTurnState: ts });
    expect(ticketBoardStage(inp)).toBe("implementation");
    expect(ticketBoardStatus(inp)).not.toBe("Verified");
  }
  for (const imp of ["stopped", "failed"]) {
    for (const ts of ["pending", "dispatching", "running"])
      expect([
        ticketBoardStage(act({ buildTurnState: ts, implementationState: imp })),
        ticketBoardStatus(act({ buildTurnState: ts, implementationState: imp })),
      ]).toEqual(["implementation", "Implementation"]);
    for (const ts of [undefined, "completed"])
      expect(ticketBoardStatus(act({ buildTurnState: ts, implementationState: imp }))).toBe(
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
  expect(boardGroups(tk, [rel])).toEqual([
    { kind: "epic", epic: rel, tickets: [tk[0], tk[2]] },
    { kind: "ticket", ticket: tk[1] },
    { kind: "ticket", ticket: tk[3] },
  ]);
  expect(boardGroups([], [rel])).toEqual([]);
  expect(
    boardGroups(
      [
        { id: "1", epicId: "a" },
        { id: "2", epicId: "b" },
      ],
      [
        { id: "a", title: "A" },
        { id: "b", title: "B" },
      ],
    ).map((g) => g.kind),
  ).toEqual(["epic", "epic"]);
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

test.each<[PresenceIn, string]>([
  [{ runtimeState: "starting", connectionInterrupted: true }, "Workspace reconnecting"],
  [{ runtimeState: "ready", connectionInterrupted: true }, "Workspace reconnecting"],
  [{ runtimeState: "stopped", connectionInterrupted: true }, "Workspace stopped"],
  [
    { changeState: "cancelled", runtimeState: "starting", connectionInterrupted: true },
    "Change cancelled",
  ],
  [{ changeState: "active", runtimeState: "create-intended" }, "Workspace starting"],
  [{ changeState: "active", runtimeState: "starting" }, "Workspace starting"],
  [{ changeState: "active", runtimeState: "ready" }, "Workspace ready"],
  [{ changeState: "active", runtimeState: "failed" }, "Workspace failed"],
  [{ changeState: "active", runtimeState: "stopping" }, "Workspace stopping"],
  [{ changeState: "active", runtimeState: "stopped" }, "Workspace stopped"],
  [{ changeState: "active", runtimeState: "pausing" }, "Workspace pausing"],
  [{ changeState: "active", runtimeState: "paused" }, "Workspace paused"],
  [{ changeState: "active", runtimeState: "resuming" }, "Workspace resuming"],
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
  expect(workspacePresence(inp)).toBe(want);
});

test.each<[In, string[], string[]?]>([
  [{ verificationState: "running" }, ["running fresh checks"]],
  [vp("running"), ["Independent review"]],
  [vf("execution-failed"), ["runner or job setup"]],
  [vf("execution-failed", { checksRetryable: true }), ["Fix its setup, then Retry checks"]],
  [vf("cancelled"), ["no application defect"]],
  [vf("skipped"), ["no code correction"]],
  [vf("unavailable"), ["diagnosis is unavailable"]],
  [{ verificationState: "failed", correctionState: "running" }, ["Automatic correction"]],
  [
    vf("check-failed", {
      verificationSummary: "Verification failed in Project checks: Validate invoice.",
      correctionState: "running",
    }),
    ["Validate invoice. Automatic correction"],
  ],
  [vp("incomplete"), ["explicitly retrying review"]],
  [vp("passed", { threads: 1 }), ["resolve the open Threads"]],
  [vp("passed", { canDevelop: true }), ["approve Delivery"]],
  [vp("passed", { canDevelop: false }), ["A developer"]],
  [vp("passed", { implementationState: "working" }), ["not submitted"], ["approve Delivery"]],
  [{ turnState: "uncertain", building: true }, ["has not replayed"]],
  [{ checksPaused: true }, ["without repeating implementation"]],
  [{ implementationState: "working", building: true }, ["being implemented"]],
  [{ implementationState: "waiting", building: true }, ["needs an answer"]],
  [{ changeState: "failed", turnState: "failed" }, ["Coding conversation", "Retry"]],
  [{ ticketState: "cancelled", turnState: "pending", building: true }, ["Work was cancelled"]],
  [
    {
      ...vp("failed"),
      changeState: "failed",
      implementationState: "failed",
      turnState: "failed",
      turnPurpose: "review",
    },
    ["Review preparation failed", "Retry review", "without repeating implementation"],
    ["Implementation could not finish"],
  ],
  [{ changeState: "delivering" }, ["existing Staging Preview"]],
  [{ changeState: "delivering", promotionState: "failed" }, ["merged, but Main Preview failed"]],
  [{ changeState: "delivered", cleanupError: "r" }, ["cleanup needs attention"]],
])("ticketProgress(%j) contains expected guidance", (o, want, forbid = []) => {
  const out = tp(o);
  has(out, ...want);
  lacks(out, ...forbid);
});

test("ticket progress precedence, verification waits, cleanup, and delivery queue", () => {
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
  has(ticketProgress({ ticketState: "ready" }), "Requirements are saved");
  has(ticketProgress({ ticketState: "ready", planning: true }), "Planning is in progress");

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
      has(
        tp({ ...bld, implementationState: imp, turnState: ts }),
        imp === "stopped" ? "Implementation is stopped" : "Implementation could not finish",
      );
    has(
      tp({
        ...bld,
        ...vp("failed"),
        implementationState: imp,
        turnPurpose: "review",
        turnState: "failed",
      }),
      "independent review is incomplete",
    );
  }
  for (const [ts, msg] of [
    ["stopped", "Implementation is stopped"],
    ["failed", "Implementation could not finish"],
    ["uncertain", "outcome is unconfirmed"],
  ] as const)
    for (const imp of ["working", "waiting", "stopped", "failed"])
      has(tp({ ...bld, turnState: ts, implementationState: imp }), msg);

  for (const cs of ["cancelled", "cancelling", "delivering", "delivered"] as const) {
    const inp = { ...sub, ...bld, changeState: cs, turnState: "pending" };
    expect(ticketProgress(inp)).toBe(ticketProgress({ ...inp, building: false, preparing: false }));
    lacks(ticketProgress(inp), "preparing the implementation");
  }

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
  has(tp({ ...prep, verificationState: "running" }), "running fresh checks");
  lacks(tp({ ...prep, ...vp("passed") }), "preparation");

  const del = (cleanupError?: string, cleanupPending?: boolean) =>
    ticketProgress({ ticketState: "done", changeState: "delivered", cleanupError, cleanupPending });
  for (const out of [del("Delivery cleanup pending"), del(undefined, true)]) {
    has(out, "Delivery is complete", "cleaning up temporary resources", "No action needed");
    lacks(out, "needs attention");
  }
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
