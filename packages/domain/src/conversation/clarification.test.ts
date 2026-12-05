import { expect, test } from "bun:test";
import { clarificationAction, unansweredClarification } from "./clarification";

const question = { id: "q", ordinal: 1, kind: "question" };
test("changed intent or an answer supersedes an unanswered question", () => {
  expect(
    unansweredClarification([question, { id: "u", ordinal: 2, kind: "user-message" }]),
  ).toBeUndefined();
  expect(
    unansweredClarification([
      question,
      { id: "a", ordinal: 2, kind: "answer", inReplyToEntryId: "q" },
    ]),
  ).toBeUndefined();
});
test("Ticket owns one restore action, while the active interview owns answering", () => {
  expect(
    clarificationAction({
      question: false,
      working: false,
      open: false,
      started: false,
    }),
  ).toEqual({ label: "Ask AI to clarify", status: false });
  const input = { question: true, working: false, open: false, started: true };
  expect(clarificationAction(input)).toEqual({ label: "Continue clarification", status: false });
  expect(clarificationAction({ ...input, open: true }).status).toBe(true);
  expect(clarificationAction({ ...input, working: true }).label).toBe("Clarification in progress");
});

test("finding the remaining question scans long answered history linearly", () => {
  let reads = 0;
  const entries = Array.from({ length: 1000 }, (_, index) => ({
    id: `entry-${index}`,
    ordinal: index,
    get kind() {
      reads++;
      return index % 2 ? "answer" : "question";
    },
    inReplyToEntryId: index % 2 ? `entry-${index - 1}` : null,
  }));
  const current = { id: "current", ordinal: 1001, kind: "question" };
  expect(unansweredClarification([...entries, current])).toBe(current);
  expect(reads).toBeLessThan(1000 * 8);
});
