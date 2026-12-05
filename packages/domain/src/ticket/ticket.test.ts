import { describe, expect, test } from "bun:test";
import { canPlanTicket, createTicketInput } from "./ticket";

describe("Ticket planning", () => {
  test("normalizes creation", () => {
    expect(
      createTicketInput.parse({
        id: crypto.randomUUID(),
        projectId: crypto.randomUUID(),
        title: "  Add audit export  ",
      }).title,
    ).toBe("Add audit export");
  });

  test("keeps lifecycle-only state outside planning authority", () => {
    expect(canPlanTicket("inbox", "ready")).toBe(true);
    expect(canPlanTicket("cancelled", "inbox")).toBe(true);
    expect(canPlanTicket("in-progress", "ready")).toBe(false);
  });
});
