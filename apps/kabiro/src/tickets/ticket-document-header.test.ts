import { describe, expect, test } from "bun:test";
import { resolveHeaderPlanningBadges } from "./ticket-header-planning-badges";
import {
  formatAgentEvalGateLine,
  hasSuppressedTicketCheckAlert,
  localizePromotionState,
} from "./ticket-section-state";

describe("resolveHeaderPlanningBadges", () => {
  test("shows Technical planning in progress and suppresses contradictory Clarification in progress", () => {
    const result = resolveHeaderPlanningBadges({
      technicalBadge: { kind: "planning-required", label: "Technical design pending" },
      hasChange: false,
      hasProposal: false,
      technicalPlanningPending: true,
      planningBusy: true,
      canInterview: true,
      clarificationAction: { label: "Clarification in progress", status: true },
    });
    expect(result).toEqual({
      technicalBadge: { label: "Technical planning in progress", live: true },
      clarificationStatus: undefined,
    });
  });

  test("also suppresses Clarification in progress when assistantPending drives status during pending technical planning", () => {
    const result = resolveHeaderPlanningBadges({
      technicalBadge: { kind: "planning-required", label: "Technical design pending" },
      hasChange: false,
      hasProposal: false,
      technicalPlanningPending: true,
      planningBusy: false,
      canInterview: true,
      clarificationAction: { label: "Clarification in progress", status: true },
    });
    expect(result).toEqual({
      technicalBadge: { label: "Technical planning in progress", live: true },
      clarificationStatus: undefined,
    });
  });

  test("retains Technical design pending when technical planning is idle and pending", () => {
    const result = resolveHeaderPlanningBadges({
      technicalBadge: { kind: "planning-required", label: "Technical design pending" },
      hasChange: false,
      hasProposal: false,
      technicalPlanningPending: true,
      planningBusy: false,
      canInterview: true,
      clarificationAction: { label: "Ask AI to clarify", status: false },
    });
    expect(result).toEqual({
      technicalBadge: { label: "Technical design pending", live: false },
      clarificationStatus: undefined,
    });
  });

  test("suppresses clarification status via explicit working flag regardless of locale label", () => {
    const result = resolveHeaderPlanningBadges({
      technicalBadge: { kind: "planning-required", label: "Technical design pending" },
      hasChange: false,
      hasProposal: false,
      technicalPlanningPending: true,
      planningBusy: false,
      canInterview: true,
      clarificationAction: { label: "Klärung läuft", status: true, working: true },
    });
    expect(result).toEqual({
      technicalBadge: { label: "Technical planning in progress", live: true },
      clarificationStatus: undefined,
    });
  });

  test("preserves Clarification in progress during product requirements interview", () => {
    const result = resolveHeaderPlanningBadges({
      technicalBadge: { kind: "hidden" },
      hasChange: false,
      hasProposal: false,
      technicalPlanningPending: false,
      planningBusy: true,
      canInterview: true,
      clarificationAction: { label: "Clarification in progress", status: true },
    });
    expect(result).toEqual({
      technicalBadge: undefined,
      clarificationStatus: "Clarification in progress",
    });
  });
});

describe("hasSuppressedTicketCheckAlert", () => {
  test.each([
    ["checks paused via checksStopId", { checksStopId: "stop-1" }, true],
    [
      "waiting for check capacity",
      { verificationState: "pending", verificationComputeWait: true },
      true,
    ],
    [
      "verification preparation failure",
      {
        verificationState: "runner-starting",
        verificationPreparationFailure: "runner image error",
      },
      true,
    ],
    [
      "promotion failure",
      { promotionState: "failed", promotionFailure: "healthcheck failed" },
      true,
    ],
    ["cleanup error", { promotionState: "succeeded", cleanupError: "volume retained" }, true],
    [
      "normal passing checks and review",
      { verificationState: "succeeded", reviewState: "passed" },
      false,
    ],
    ["normal running checks", { verificationState: "running" }, false],
  ] as const)("%s -> %s", (_label, details, expected) => {
    expect(hasSuppressedTicketCheckAlert(details, { building: false })).toBe(expected);
  });

  test("localizes raw promotionState enums instead of returning raw strings", () => {
    expect(localizePromotionState("switching")).toBe("switching traffic");
    expect(localizePromotionState("succeeded")).toBe("live");
    expect(localizePromotionState("unexpected-backend-state")).toBe("in progress");
  });

  test.each([
    ["no evals", undefined, undefined],
    ["zero evals", { total: 0, passed: 0, failed: 0, pending: 0 }, undefined],
    [
      "all passed",
      { total: 4, passed: 4, failed: 0, pending: 0 },
      { tone: "pass", text: "Agent tests: 4/4 passed" },
    ],
    [
      "failed prioritized",
      { total: 4, passed: 2, failed: 1, pending: 1 },
      { tone: "fail", text: "Agent tests: 1 of 4 failed" },
    ],
    [
      "pending when none failed",
      { total: 3, passed: 1, failed: 0, pending: 2 },
      { tone: "pending", text: "Agent tests: 2 of 3 not run yet" },
    ],
  ] as const)("formats agent eval delivery gate: %s", (_label, summary, expected) => {
    expect(formatAgentEvalGateLine(summary)).toEqual(expected);
  });
});
