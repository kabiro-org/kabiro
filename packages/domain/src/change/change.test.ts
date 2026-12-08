import { expect, test } from "bun:test";
import { changeIdentity } from "./change";
import { implementationInput } from "./implementation";

test("changeIdentity is deterministic and implementationInput enforces coding reasoning bounds", () => {
  const t = crypto.randomUUID();
  const a = crypto.randomUUID();
  expect(changeIdentity(t, a)).toEqual(changeIdentity(t, a));
  expect(changeIdentity(t, a).branchName).toMatch(/^kabiro\/change-[0-9a-f]{12}$/);

  const base = { commandId: crypto.randomUUID(), revisionId: crypto.randomUUID() };
  expect(implementationInput.parse(base)).toEqual(base);
  for (const codingReasoning of ["medium", "high", "xhigh", "max"] as const)
    expect(implementationInput.parse({ ...base, codingReasoning })).toEqual({
      ...base,
      codingReasoning,
    });
  for (const codingReasoning of ["none", "low", "", null])
    expect(implementationInput.safeParse({ ...base, codingReasoning }).success).toBe(false);
  expect(implementationInput.safeParse({ ...base, modelId: "unapproved" }).success).toBe(false);
});
