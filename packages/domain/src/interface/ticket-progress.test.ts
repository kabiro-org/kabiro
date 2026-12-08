import { expect, test } from "bun:test";
import { deliveryBlocker, type TicketProgressInput, ticketProgress } from "./ticket-progress";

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
const chk = (o: In, want: string) => has(tp(o), want);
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
      chk(
        { ...bld, implementationState: imp, turnState: ts },
        imp === "stopped" ? "Implementation is stopped" : "Implementation could not finish",
      );
    chk(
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
      chk({ ...bld, turnState: ts, implementationState: imp }, msg);

  for (const cs of ["cancelled", "cancelling", "delivering", "delivered"] as const) {
    const inp = { ...sub, ...bld, changeState: cs, turnState: "pending" };
    expect(ticketProgress(inp)).toBe(ticketProgress({ ...inp, building: false, preparing: false }));
    lacks(ticketProgress(inp), "preparing the implementation");
  }
  chk({ ticketState: "cancelled", turnState: "pending", building: true }, "Work was cancelled");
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
  chk({ ...prep, verificationState: "running" }, "running fresh checks");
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
  for (const [o, want] of rows) chk(o, want);
  has(ticketProgress({ ticketState: "ready" }), "Requirements are saved");
  has(ticketProgress({ ticketState: "ready", planning: true }), "Planning is in progress");
  const unsub = tp(vp("passed", { implementationState: "working" }));
  has(unsub, "not submitted");
  lacks(unsub, "approve Delivery");
  chk(
    vf("check-failed", {
      verificationSummary: "Verification failed in Project checks: Validate invoice.",
      correctionState: "running",
    }),
    "Validate invoice. Automatic correction",
  );

  const del = (cleanupError?: string) =>
    ticketProgress({ ticketState: "done", changeState: "delivered", cleanupError });
  const pend = del("Delivery cleanup pending");
  has(pend, "Delivery is complete", "cleaning up temporary resources", "No action needed");
  lacks(pend, "needs attention");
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
