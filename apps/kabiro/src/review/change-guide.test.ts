import { describe, expect, test } from "bun:test";
import {
  buildCriteriaMatrix,
  classifyReviewPath,
  filterReviewFindings,
  summarizeFindingsScope,
} from "./change-guide-model";

describe("Linear-inspired Change Guide", () => {
  test("classifies core implementation files separately from test and generated files", () => {
    expect(classifyReviewPath("apps/kabiro/src/desktop/top-dock.tsx")).toBe("core");
    expect(classifyReviewPath("apps/kabiro/src/desktop/top-dock.test.ts")).toBe("test");
    expect(classifyReviewPath("test/browser/orchestrator-ux.spec.ts")).toBe("test");
    expect(classifyReviewPath("packages/zero-schema/src/schema.generated.ts")).toBe("generated");
    expect(classifyReviewPath("packages/db/migrations/0001_baseline.sql")).toBe("generated");
    expect(classifyReviewPath("bun.lock")).toBe("generated");
  });

  test("maps ticket acceptance criteria 1:1 against verified review criteria evidence", () => {
    const matrix = buildCriteriaMatrix(
      ["Users can upload an avatar", "State persists across reload"],
      [
        {
          criterion: 1,
          status: "passed",
          evidence: "Verified in profile.test.ts and browser E2E.",
        },
      ],
    );
    expect(matrix).toEqual([
      {
        index: 1,
        text: "Users can upload an avatar",
        status: "passed",
        evidence: "Verified in profile.test.ts and browser E2E.",
      },
      {
        index: 2,
        text: "State persists across reload",
        status: "unverified",
        evidence: undefined,
      },
    ]);
  });

  test("summarizes scope and filters blocking/advisory/core findings accurately", () => {
    const findings = [
      {
        severity: "blocking" as const,
        title: "Missing auth check",
        explanation: "Route skipped session guard.",
        path: "apps/kabiro/src/server/routes.ts",
        line: 42,
        reproduction: "Send unauthenticated POST.",
      },
      {
        severity: "advisory" as const,
        title: "Test fixture repetition",
        explanation: "Can extract helper.",
        path: "test/browser/orchestrator-ux.spec.ts",
        reproduction: "Inspect test file.",
      },
    ];
    expect(summarizeFindingsScope(findings)).toEqual({
      totalFiles: 2,
      coreFiles: 1,
      testFiles: 1,
      generatedFiles: 0,
      blockingCount: 1,
      advisoryCount: 1,
    });
    expect(filterReviewFindings(findings, "blocking")).toHaveLength(1);
    expect(filterReviewFindings(findings, "advisory")).toHaveLength(1);
    expect(filterReviewFindings(findings, "core")).toHaveLength(1);
  });
});
