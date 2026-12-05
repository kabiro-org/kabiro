import { expect, test } from "bun:test";
import { assistantContext } from "./assistant-context";

test("only an implemented Ticket with a Change selects Build", () => {
  expect(assistantContext({ ticketChangeId: "change" })).toBe("build");
  expect(assistantContext({ ticketChangeId: undefined })).toBe("plan");
});
